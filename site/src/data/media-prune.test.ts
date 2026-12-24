import "fake-indexeddb/auto";

import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { actors, customPicturePath } from "~/modules/actors";
import { generations } from "~/modules/generation";
import { workspaces } from "~/modules/identity";
import type { Db } from "~/server/db/types";
import { ensureShotsProject } from "~/server/shots";
import { mediaFileIds, saveMediaFiles } from "../media";
import { installFakeLocks } from "../render/fake-locks";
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
