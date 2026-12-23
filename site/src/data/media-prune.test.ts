import "fake-indexeddb/auto";

import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { actors, customPicturePath } from "~/modules/actors";
import { workspaces } from "~/modules/identity";
import { mediaFileIds, saveMediaFiles } from "../media";
import { installFakeLocks } from "../render/fake-locks";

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
});
