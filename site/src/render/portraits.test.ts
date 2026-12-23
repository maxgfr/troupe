import "fake-indexeddb/auto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { customPicturePath } from "~/modules/actors/pictures";
import { clearMediaFiles, saveMediaFile } from "../media";
import { loadPortraits } from "./portraits";

// What a picture holds, in place of its decoded pixels.
const decode = async (blob: Blob) => ({ text: await blob.text() }) as unknown as ImageBitmap;
const fetched = vi.fn(async (url: string) => new Response(`site:${url}`));

beforeEach(async () => {
  await clearMediaFiles();
  vi.stubGlobal("createImageBitmap", decode);
  vi.stubGlobal("fetch", fetched);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("the portraits a browser render draws", () => {
  it("come from this browser for an actor made in it, as from the site for the cast", async () => {
    const front = customPicturePath("a1", 1, "front.webp");
    const happy = customPicturePath("a1", 1, "happy.png");
    for (const path of [front, happy])
      await saveMediaFile({ id: path, storagePath: path, blob: new Blob([`stored:${path}`]) });
    const made = await loadPortraits({ front, happy }, ["front", "happy"], "/troupe/");
    expect(made).toEqual({ front: { text: `stored:${front}` }, happy: { text: `stored:${happy}` } });
    expect(fetched).not.toHaveBeenCalled();

    expect(await loadPortraits({ front: "actors/lea/v1/front.webp" }, ["front"], "/troupe/")).toEqual({
      front: { text: "site:/troupe/actors/lea/v1/front.webp" },
    });
  });

  it("leaves out a picture that is no longer there", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await loadPortraits({ front: customPicturePath("a2", 1, "front.webp") }, ["front"], "/troupe/")).toEqual({});
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
