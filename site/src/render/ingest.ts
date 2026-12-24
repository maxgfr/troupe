import { eq, inArray } from "drizzle-orm";

import { generations, ingestRender, mediaAssets, type RenderIngestor } from "~/modules/generation";
import type { Db } from "~/server/db/types";
import { sha256Hex } from "~/server/shot-media-core";
import type { UnkeptRender } from "~/app/_components/edition";
import { browserMedia, saveMediaFile, type MediaFile } from "../media";
import { knownJob, pruneJobs, readAll, type JobSettlement } from "./jobs";
import { setUnkept } from "./unkept";

// The browser edition's counterpart of persistProviderRender
// (src/server/media/storage.ts), in two steps around the reconcile
// transaction of a database every tab shares.
//
// Inside it, the ingest only records the render, from what the page found when
// the render ended (runner.ts read the file back with a <video> and hashed
// it) and the adapter's status check just read (knownJob): no IndexedDB, no
// probe. After it commits, keepSettledRenders stores the file under the asset
// the database recorded, where the media service worker serves it, then
// forgets the job. A rolled-back commit leaves no file and keeps the job, so
// the next poll records it again.
//
// A reconciling call's result never points the page at a render before its
// file is stored: the browser edition's tRPC client (site/src/trpc.tsx) runs
// keepSettledRenders before it hands that result over. Other reads
// (benchmark.list, an export) do not wait: for the moment between another
// tab's commit and that tab storing the file, they can list a render whose
// file the media service worker does not have yet (it answers 404 until then).

export const ingestBrowserRender: RenderIngestor = async (db, gen, status, adapter) => {
  if (gen.outputAssetId) return;
  if (adapter.family === "catalog") return ingestCloudRender(db, gen, status, adapter);
  const job = knownJob(status.providerJobId);
  // getJob read the job just before, in this tab; without it, the next poll retries.
  if (!job?.probe || !job.checksum || !job.video)
    throw new Error("The finished render's details have not been read yet.");
  await ingestRender(db, {
    generationId: gen.id,
    bytes: job.video.size,
    checksum: job.checksum,
    probe: async () => ({ ...job.probe, storage: "indexeddb" }),
  });
};

// A cloud model's render (OpenRouter, on the visitor's key): the video is
// downloaded from the provider and kept under the asset the database records,
// before the transaction commits. A rolled-back commit leaves an orphan file
// in IndexedDB and the job unrecorded: the next poll downloads it again.
const ingestCloudRender: RenderIngestor = async (db, gen, status, adapter) => {
  if (!status.outputUrl || !adapter.downloadResult) throw new Error("The provider returned no downloadable video.");
  const bytes = await adapter.downloadResult(status.outputUrl);
  const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "video/mp4" });
  const meta = await probeVideo(blob);
  const asset = await ingestRender(db, {
    generationId: gen.id,
    bytes: bytes.length,
    checksum: await sha256Hex(bytes),
    probe: async () => ({ ...meta, storage: "indexeddb" }),
  });
  await saveMediaFile({ id: asset.id, storagePath: asset.storagePath, blob });
};

// What a <video> reads from the file: its size and length, as ffprobe gives
// them on a server.
function probeVideo(blob: Blob): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const video = document.createElement("video");
    const done = (meta: Record<string, unknown>) => {
      URL.revokeObjectURL(url);
      video.removeAttribute("src");
      resolve(meta);
    };
    video.preload = "metadata";
    video.muted = true;
    video.onloadedmetadata = () =>
      done({
        width: video.videoWidth,
        height: video.videoHeight,
        durationS: Number.isFinite(video.duration) ? video.duration : undefined,
      });
    video.onerror = () => done({});
    setTimeout(() => done({}), 10_000);
    video.src = url;
  });
}

// Whether the studio is done with each job: settled once its render is
// recorded (with the file to keep) or failed; jobs it has no record of are
// left out.
export async function settledBrowserJobs(db: Db, jobIds: string[]): Promise<Map<string, JobSettlement>> {
  if (jobIds.length === 0) return new Map();
  const rows = await db
    .select({
      providerJobId: generations.providerJobId,
      status: generations.status,
      assetId: mediaAssets.id,
      storagePath: mediaAssets.storagePath,
    })
    .from(generations)
    .leftJoin(mediaAssets, eq(mediaAssets.id, generations.outputAssetId))
    .where(inArray(generations.providerJobId, jobIds));
  return new Map(
    rows.map((row): [string, JobSettlement] => [
      row.providerJobId!,
      row.assetId && row.storagePath
        ? { state: "settled", file: { assetId: row.assetId, storagePath: row.storagePath } }
        : row.status === "failed"
          ? { state: "settled" }
          : { state: "pending" },
    ]),
  );
}

// After a reconciling call committed: keep the files of the renders it
// recorded, then forget their jobs. One the browser has no room for stays
// with its job, and the pages are told (./unkept.ts): the studio has it as
// completed, but there is no video to show until a later call stores it.
export async function keepSettledRenders(db: Db): Promise<void> {
  const unkept: UnkeptRender[] = [];
  let settled = false;
  try {
    await pruneJobs(
      async (ids) => {
        const settlements = await settledBrowserJobs(db, ids);
        settled = true;
        return settlements;
      },
      async ({ assetId, storagePath }, blob) => {
        try {
          await saveMediaFile({ id: assetId, storagePath, blob });
        } catch (error) {
          unkept.push({
            url: browserMedia.urlFor(assetId),
            full: error instanceof Error && error.name === "QuotaExceededError",
          });
          throw error;
        }
      },
    );
    settled = true;
  } finally {
    // A call that failed before trying says nothing about the files.
    if (settled) setUnkept(unkept);
  }
}

// The videos of recorded renders whose file is not stored yet (no room, or
// about to be): still with their job, under the asset the studio recorded.
// A backup takes them from here.
export async function unstoredRenders(db: Db): Promise<MediaFile[]> {
  const jobs = (await readAll()).filter((record) => record.video);
  const settled = await settledBrowserJobs(
    db,
    jobs.map((record) => record.id),
  );
  return jobs.flatMap(({ id, video }) => {
    const outcome = settled.get(id);
    if (!video || outcome?.state !== "settled" || !outcome.file) return [];
    return [{ id: outcome.file.assetId, storagePath: outcome.file.storagePath, blob: video }];
  });
}
