import "fake-indexeddb/auto";

import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { actors, customPicturePath } from "~/modules/actors";
import { generations, mediaAssets } from "~/modules/generation";
import { workspaces } from "~/modules/identity";
import type { Db } from "~/server/db/types";
import { ensureShotsProject } from "~/server/shots";
import { mediaFileIds, saveMediaFiles } from "../media";
import { installFakeLocks } from "../render/fake-locks";
import { saveJob } from "../render/jobs";
import type { MediaShotInput } from "../shims/shot-media";

// The clean-up on start against the studio's real database: PGlite, here
// without the worker that holds it in the page.
vi.mock("@electric-sql/pglite/worker", () => ({ PGliteWorker: { create: async () => new PGlite() } }));
vi.stubGlobal("BroadcastChannel", undefined);
vi.stubGlobal(
  "Worker",
  class {
    addEventListener() {}
    terminate() {}
  },
);

beforeAll(() => void installFakeLocks());

describe("the clean-up on start", () => {
  it("keeps the pictures of the actors made in this browser, and only those", async () => {
    const { browserDatabase } = await import("../db/client");
    const { pruneUnreferencedMedia } = await import("./local-data");
    const { db } = await browserDatabase();
    const [workspace] = await db.select({ id: workspaces.id }).from(workspaces);
    const [made] = await db
      .insert(actors)
      .values({
        workspaceId: workspace!.id,
        name: "Nadia",
        gender: "female",
        ageRange: "25-34",
        style: "casual",
        voiceProfile: "warm",
        kind: "custom",
        assetVersion: 1,
      })
      .returning({ id: actors.id });
    const kept = customPicturePath(made!.id, 1, "front.webp");
    const orphan = customPicturePath("00000000-0000-4000-8000-000000000000", 1, "front.webp");
    const file = (id: string) => ({ id, storagePath: id, blob: new Blob(["picture"], { type: "image/webp" }) });
    await saveMediaFiles([file(kept), file(orphan), file("left-over")]);
    await pruneUnreferencedMedia();
    expect(await mediaFileIds()).toEqual([kept]);
  });

  it("leaves alone a photo another tab has stored and is about to record", async () => {
    const { browserDatabase } = await import("../db/client");
    const { pruneUnreferencedMedia } = await import("./local-data");
    const { renderMediaShot } = await import("../shims/shot-media");
    const { db } = await browserDatabase();
    const [workspace] = await db.select({ id: workspaces.id }).from(workspaces);
    const projectId = await ensureShotsProject(db, workspace!.id);
    // The clean-up starts right before the photo is recorded.
    let pruning: Promise<void> | undefined;
    const transaction: Db["transaction"] = async (run) => {
      pruning = pruneUnreferencedMedia();
      await new Promise((resolve) => setTimeout(resolve, 100));
      return db.transaction(run);
    };
    const slow = new Proxy(db, {
      get: (target, key) => (key === "transaction" ? transaction : (Reflect.get(target, key) as unknown)),
    });
    const png = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 3, 0, 0, 0, 2, 8, 6,
      0, 0, 0,
    ]);
    const model = { key: "photo", medium: "image", provider: "openai", modelId: "gpt-image-2" };
    const shot = await renderMediaShot(
      slow,
      {
        projectId,
        model: model as MediaShotInput["model"],
        apiKey: "sk-test",
        text: "A mug",
        image: { aspectRatio: "1:1" },
        estimatedCostUsd: null,
      },
      {
        image: async () => ({ images: [{ data: png, mediaType: "image/png" }], warnings: [] }) as never,
        speech: async () => {
          throw new Error("not a voice clip");
        },
      },
    );
    await pruning;
    expect(shot.status).toBe("completed");
    const [row] = await db.select().from(generations).where(eq(generations.id, shot.id));
    expect(await mediaFileIds()).toContain(row!.outputAssetId);
  });
});

describe("a backup", () => {
  it("holds the video of a render this browser had no room to store, still with its job", async () => {
    const { browserDatabase } = await import("../db/client");
    const { localData } = await import("./local-data");
    const { unpackBackup } = await import("./backup");
    const { db } = await browserDatabase();
    const [workspace] = await db.select({ id: workspaces.id }).from(workspaces);
    const projectId = await ensureShotsProject(db, workspace!.id);
    const storagePath = `renders/${projectId}/unkept.mp4`;
    const [asset] = await db
      .insert(mediaAssets)
      .values({
        workspaceId: workspace!.id,
        kind: "render",
        storagePath,
        mimeType: "video/mp4",
        bytes: 9,
        checksum: "abc123",
      })
      .returning({ id: mediaAssets.id });
    const render = {
      projectId,
      modelKey: "browser",
      provider: "local",
      modelId: "browser",
      inputMode: "text",
    } as const;
    const shape = { tier: "draft", prompt: "A mug", aspectRatio: "9:16", durationS: 5, resolution: "720p" } as const;
    await db.insert(generations).values([
      { ...render, ...shape, status: "completed", providerJobId: "job-unkept", outputAssetId: asset!.id },
      { ...render, ...shape, status: "in_progress", providerJobId: "job-pending" },
    ]);
    const finished = { status: "succeeded", job: {} as never, createdAt: Date.now() } as const;
    await saveJob({ ...finished, id: "job-unkept", video: new Blob(["mp4-bytes"], { type: "video/mp4" }) });
    await saveJob({ ...finished, id: "job-pending", video: new Blob(["not recorded"], { type: "video/mp4" }) });
    await saveMediaFiles([
      { id: "kept", storagePath: "renders/kept.mp4", blob: new Blob(["k"], { type: "video/mp4" }) },
    ]);

    const { blob } = await localData.exportBackup();
    const { media } = await unpackBackup(new File([blob], "backup.tar"));
    const unkept = media.find((file) => file.id === asset!.id);
    expect(unkept?.storagePath).toBe(storagePath);
    expect(await unkept?.blob.text()).toBe("mp4-bytes");
    expect(media.filter((file) => file.id === "kept" || file.id === asset!.id)).toHaveLength(2);
    // A render the studio has not recorded has no file to go by.
    expect(await Promise.all(media.map((file) => file.blob.text()))).not.toContain("not recorded");
  });
});
