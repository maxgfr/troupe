import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTestDb, type TestDb } from "~/test/db";
import { seedFixture, type Fixture } from "~/test/fixture";
import { testCaller } from "~/test/caller";
import { fakeAdapter, finishGeneration, type FakeAdapter } from "~/test/adapters";
import type { Db } from "~/server/db/types";
import { generations } from "~/modules/generation";
import { ensureShotsProject } from "~/server/shots";

const MEMBER = "81111111-1111-4111-8111-111111111111";
const STRANGER = "82222222-2222-4222-8222-222222222222";

let t: TestDb;
let db: Db;
let fx: Fixture;
let model: FakeAdapter;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db as unknown as Db;
  await seedFixture(db, { userId: STRANGER, name: "Stranger" });
});

// A workspace of its own for every test: none sees another's shots.
beforeEach(async () => {
  fx = await seedFixture(db, { userId: MEMBER, name: "Shots router" });
  model = fakeAdapter({ modelKey: "fal-kling", family: "fal" });
});

const caller = (userId = MEMBER, adapters = [model]) => testCaller({ db, userId, adapters });

const SHOT = {
  modelKeys: ["fal-kling"],
  aspectRatio: "16:9",
  durationS: 5,
  resolution: "720p",
  text: "A slow dolly toward a steaming cup of coffee at dawn.",
};

describe("shots router", () => {
  it("renders a described shot without any script, in the format asked for", async () => {
    const [launched] = await caller().shots.launch({ workspaceId: fx.workspaceId, ...SHOT });
    expect(launched).toMatchObject({ status: "in_progress" });
    expect(model.calls).toHaveLength(1);
    expect(model.calls[0]).toMatchObject({ prompt: SHOT.text, aspectRatio: "16:9", durationS: 5, resolution: "720p" });
    expect(model.calls[0]!.script).toBeUndefined();

    const gallery = await caller().shots.list({ workspaceId: fx.workspaceId });
    expect(gallery).toHaveLength(1);
    expect(gallery[0]).toMatchObject({ prompt: SHOT.text, modelLabel: "fal-kling", favorite: false, videoUrl: null });
  });

  it("renders the same shot several times when asked, each its own render", async () => {
    const launched = await caller().shots.launch({ workspaceId: fx.workspaceId, ...SHOT, count: 3 });
    expect(launched).toHaveLength(3);
    expect(new Set(launched.map((l) => l.id)).size).toBe(3);
    expect(model.calls).toHaveLength(3);
  });

  it("renders the same shot on several models side by side, sound left to each model's rule", async () => {
    const veo = fakeAdapter({ modelKey: "veo", family: "veo", capabilities: { audio: "always" } });
    const silent = fakeAdapter({ modelKey: "silent", capabilities: { audio: "none" } });
    const launched = await caller(MEMBER, [model, veo, silent]).shots.launch({
      workspaceId: fx.workspaceId,
      ...SHOT,
      modelKeys: ["fal-kling", "veo", "silent"],
      audio: false,
      count: 2,
    });
    expect(launched.map((l) => l.modelKey)).toEqual(["fal-kling", "veo", "silent", "fal-kling", "veo", "silent"]);
    expect(model.calls.map((c) => c.audio)).toEqual([false, false]);
    expect(veo.calls.map((c) => c.audio)).toEqual([true, true]);
    expect(silent.calls.map((c) => c.audio)).toEqual([false, false]);
    const gallery = await caller(MEMBER, [model, veo, silent]).shots.list({ workspaceId: fx.workspaceId });
    expect(new Set(gallery.map((s) => s.modelLabel))).toEqual(new Set(["fal-kling", "veo", "silent"]));
  });

  it("calls no model when one of the chosen models cannot take the settings, and names it", async () => {
    const square = fakeAdapter({ modelKey: "square", aspectRatios: ["1:1"] });
    await expect(
      caller(MEMBER, [model, square]).shots.launch({
        workspaceId: fx.workspaceId,
        ...SHOT,
        modelKeys: ["fal-kling", "square"],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringMatching(/^square: .*16:9/) });
    expect(model.calls).toHaveLength(0);
    expect(square.calls).toHaveLength(0);
    expect(await caller().shots.list({ workspaceId: fx.workspaceId })).toHaveLength(0);
  });

  it("caps a launch at eight renders in all", async () => {
    const others = ["a", "b", "c"].map((k) => fakeAdapter({ modelKey: k }));
    await expect(
      caller(MEMBER, [model, ...others]).shots.launch({
        workspaceId: fx.workspaceId,
        ...SHOT,
        modelKeys: ["fal-kling", "a", "b", "c"],
        count: 3,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("At most 8 renders") });
    expect(model.calls).toHaveLength(0);
  });

  it("describes the chosen actor in the prompt", async () => {
    await caller().shots.launch({ workspaceId: fx.workspaceId, ...SHOT, actorId: fx.actorId });
    expect(model.calls[0]!.prompt).toMatch(/^A slow dolly .*\n\nOn screen: .+, adult, .+ style\. Voice: .+\.$/s);
  });

  it("keeps its renders out of the projects list", async () => {
    await caller().shots.launch({ workspaceId: fx.workspaceId, ...SHOT });
    await caller().shots.launch({ workspaceId: fx.workspaceId, ...SHOT });
    const listed = await caller().identity.projects({ workspaceId: fx.workspaceId });
    expect(listed.map((p) => p.id)).toEqual([fx.projectId]);
  });

  it("refuses settings the model cannot render, before any model call", async () => {
    await expect(
      caller().shots.launch({ workspaceId: fx.workspaceId, ...SHOT, aspectRatio: "1:1" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("not the 1:1 format") });
    expect(model.calls).toHaveLength(0);
  });

  it("offers the in-browser renderer as one that needs a project", async () => {
    const browser = fakeAdapter({ modelKey: "browser", family: "browser" });
    const { models } = await caller(MEMBER, [model, browser]).shots.models({ workspaceId: fx.workspaceId });
    expect(models.find((m) => m.key === "browser")).toMatchObject({
      needsScript: true,
      available: false,
      unavailableReason: expect.stringContaining("Launch it from a project"),
    });
    expect(models.find((m) => m.key === "fal-kling")).toMatchObject({ needsScript: false, available: true });
    await expect(
      caller(MEMBER, [model, browser]).shots.launch({ workspaceId: fx.workspaceId, ...SHOT, modelKeys: ["browser"] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(browser.calls).toHaveLength(0);
  });

  it("keeps favorites in their own scope", async () => {
    const [a, b] = await caller().shots.launch({ workspaceId: fx.workspaceId, ...SHOT, count: 2 });
    await caller().shots.favorite({ workspaceId: fx.workspaceId, generationId: a!.id, on: true });
    const favorites = await caller().shots.list({ workspaceId: fx.workspaceId, favorites: true });
    expect(favorites.map((s) => s.id)).toEqual([a!.id]);
    await caller().shots.favorite({ workspaceId: fx.workspaceId, generationId: a!.id, on: false });
    expect(await caller().shots.list({ workspaceId: fx.workspaceId, favorites: true })).toHaveLength(0);
    expect((await caller().shots.list({ workspaceId: fx.workspaceId })).map((s) => s.id).sort()).toEqual(
      [a!.id, b!.id].sort(),
    );
  });

  it("refuses to delete a shot still rendering, and deletes it once it has finished", async () => {
    const [shot] = await caller().shots.launch({ workspaceId: fx.workspaceId, ...SHOT });
    await expect(
      caller().shots.delete({ workspaceId: fx.workspaceId, generationIds: [shot!.id] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("still rendering") });
    await finishGeneration(db, shot!.id, { kind: "failed", errorCode: "X" });
    expect(await caller().shots.delete({ workspaceId: fx.workspaceId, generationIds: [shot!.id] })).toEqual({
      deleted: 1,
    });
    expect(await caller().shots.list({ workspaceId: fx.workspaceId })).toHaveLength(0);
  });

  it("relaunches a failed shot once, with the same text and settings", async () => {
    const [shot] = await caller().shots.launch({ workspaceId: fx.workspaceId, ...SHOT });
    await finishGeneration(db, shot!.id, { kind: "failed", errorCode: "X" });
    await caller().shots.relaunch({ workspaceId: fx.workspaceId, generationId: shot!.id });
    expect(model.calls).toHaveLength(2);
    expect(model.calls[1]).toMatchObject({ prompt: SHOT.text, aspectRatio: "16:9", durationS: 5 });
    await expect(
      caller().shots.relaunch({ workspaceId: fx.workspaceId, generationId: shot!.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("already relaunched") });
    // The retried shot can be deleted though its relaunch points at it.
    expect(await caller().shots.delete({ workspaceId: fx.workspaceId, generationIds: [shot!.id] })).toEqual({
      deleted: 1,
    });
  });

  it("relaunches the whole text of a shot with an actor, one that names what is on screen included", async () => {
    const text = "A cup on a table.\n\nOn screen: 50% off, this week.\n\nSlow zoom.";
    const [shot] = await caller().shots.launch({ workspaceId: fx.workspaceId, ...SHOT, text, actorId: fx.actorId });
    await finishGeneration(db, shot!.id, { kind: "failed", errorCode: "X" });
    await caller().shots.relaunch({ workspaceId: fx.workspaceId, generationId: shot!.id });
    expect(model.calls[0]!.prompt.startsWith(text)).toBe(true);
    expect(model.calls[1]!.prompt).toBe(model.calls[0]!.prompt);
  });

  it("relaunches a silent shot silent, and one left to the model with its sound", async () => {
    for (const [i, [audio, again]] of (
      [
        [false, false],
        [true, true],
        [undefined, true],
      ] as const
    ).entries()) {
      const [shot] = await caller().shots.launch({ workspaceId: fx.workspaceId, ...SHOT, audio });
      await finishGeneration(db, shot!.id, { kind: "failed", errorCode: "X" });
      await caller().shots.relaunch({ workspaceId: fx.workspaceId, generationId: shot!.id });
      expect(model.calls[2 * i + 1]!.audio, String(audio)).toBe(again);
    }
    // The gallery knows the choice too, for Reuse.
    const gallery = await caller().shots.list({ workspaceId: fx.workspaceId });
    expect(gallery.filter((s) => (s.options as { audio?: boolean } | null)?.audio === false)).toHaveLength(2);
  });

  it("fails a photo whose launch was cut short, so it can be deleted or relaunched", async () => {
    const projectId = await ensureShotsProject(db, fx.workspaceId);
    const row = {
      projectId,
      modelKey: "photo-openai-gpt-image-2",
      provider: "openai",
      modelId: "gpt-image-2",
      inputMode: "text" as const,
      tier: "draft" as const,
      prompt: "A mug of coffee on linen.",
      aspectRatio: "1:1",
      durationS: 0,
      resolution: "",
      status: "in_progress" as const,
    };
    const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
    // Two left by a closed page an hour ago; one still being drawn; a video,
    // whose job is followed elsewhere.
    const [cut, unseen, drawing, video] = await db
      .insert(generations)
      .values([
        { ...row, medium: "image", createdAt: minutesAgo(60) },
        { ...row, medium: "image", createdAt: minutesAgo(60) },
        { ...row, medium: "image", createdAt: minutesAgo(2) },
        { ...row, medium: "video", createdAt: minutesAgo(60) },
      ])
      .returning({ id: generations.id });
    const remove = (id: string) => caller().shots.delete({ workspaceId: fx.workspaceId, generationIds: [id] });

    // Without the gallery having been read before.
    expect(await remove(unseen!.id)).toEqual({ deleted: 1 });
    await expect(remove(drawing!.id)).rejects.toMatchObject({ message: expect.stringMatching(/still rendering/) });
    const gallery = await caller().shots.list({ workspaceId: fx.workspaceId });
    const status = (id: string) => gallery.find((shot) => shot.id === id);
    expect(status(cut!.id)).toMatchObject({
      status: "failed",
      errorCode: "INTERRUPTED",
      errorDetail: expect.stringMatching(/interrupted.*may have billed/),
    });
    expect(status(drawing!.id)).toMatchObject({ status: "in_progress" });
    expect(status(video!.id)).toMatchObject({ status: "in_progress" });
    expect(await remove(cut!.id)).toEqual({ deleted: 1 });
  });

  it("gives the newest forty shots, and every earlier one when asked for more", async () => {
    const projectId = await ensureShotsProject(db, fx.workspaceId);
    const at = Date.now() - 60_000;
    await db.insert(generations).values(
      Array.from({ length: 45 }, (_, i) => ({
        projectId,
        modelKey: "fal-kling",
        provider: "fal",
        modelId: "kling",
        inputMode: "text" as const,
        tier: "draft" as const,
        prompt: `Shot ${i}`,
        aspectRatio: "16:9",
        durationS: 5,
        resolution: "720p",
        status: "failed" as const,
        // Launched in one go: some share their time.
        createdAt: new Date(at + Math.floor(i / 5)),
      })),
    );
    const list = async (limit?: number) =>
      (await caller().shots.list({ workspaceId: fx.workspaceId, limit })).map((shot) => shot.id);
    const newest = await list();
    expect(newest).toHaveLength(40);
    const all = await list(81);
    expect(all).toHaveLength(45);
    expect(all.slice(0, 40)).toEqual(newest);
  });

  it("shows a workspace's shots to its members only", async () => {
    const [shot] = await caller().shots.launch({ workspaceId: fx.workspaceId, ...SHOT });
    await expect(caller(STRANGER).shots.list({ workspaceId: fx.workspaceId })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      caller(STRANGER).shots.favorite({ workspaceId: fx.workspaceId, generationId: shot!.id, on: true }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
