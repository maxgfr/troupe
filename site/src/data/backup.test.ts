import { describe, expect, it } from "vitest";

import { customPicturePath } from "~/modules/actors/pictures";
import { BackupTooNewError } from "~/server/db/pglite-migrate";
import { backupFilename, checkManifest, checkMigrations, packBackup, summarize, unpackBackup } from "./backup";
import { readTar, writeTar } from "./tar";

const database = {
  migrations: ["0000_init.sql", "0001_more.sql"],
  tables: {
    troupe_project: [
      { id: "p1", title: "Kept" },
      { id: "p2", title: "Also kept" },
    ],
    troupe_script: [],
  },
};
const clip = (n: number) => new Blob([new Uint8Array(n).fill(7)], { type: "video/mp4" });
const media = [
  { id: "a1", storagePath: "browser/a1.mp4", blob: clip(1500) },
  { id: "a2", storagePath: "browser/a2.mp4", blob: clip(10) },
];
const now = new Date(2026, 9, 5, 9, 45);

describe("browser edition backups", () => {
  it("round-trips the database and every file", async () => {
    const { blob, filename } = packBackup({ database, media, now });
    expect(filename).toBe("troupe-backup-2026-10-05-0945.tar");
    const backup = await unpackBackup(blob);
    expect(backup.database).toEqual(database);
    expect(backup.createdAt.getTime()).toBe(now.getTime());
    expect(backup.media.map((m) => [m.id, m.storagePath, m.blob.type, m.blob.size])).toEqual([
      ["a1", "browser/a1.mp4", "video/mp4", 1500],
      ["a2", "browser/a2.mp4", "video/mp4", 10],
    ]);
    expect(new Uint8Array(await backup.media[0]!.blob.arrayBuffer())).toEqual(new Uint8Array(1500).fill(7));
    expect(summarize(backup)).toEqual({ createdAt: now, projects: 2, videos: 2, bytes: 1510 });
  });

  it("round-trips the pictures of an actor made here, which no video count includes", async () => {
    // As storeActorPicture (site/src/shims/actor-pictures.ts) keeps them:
    // the storage path is the id.
    const pictures = ["front.webp", "three-quarter.png", "speaking.jpg"].map((file) => {
      const path = customPicturePath("6f1c1a52-3a0e-4f0e-9a51-1b0d7c2f4e10", 12, file);
      return { id: path, storagePath: path, blob: new Blob([file], { type: "image/webp" }) };
    });
    const backup = await unpackBackup(packBackup({ database, media: [...media, ...pictures], now }).blob);
    expect(backup.media.slice(2).map((m) => [m.id, m.storagePath, m.blob.type])).toEqual(
      pictures.map((p) => [p.id, p.id, "image/webp"]),
    );
    expect(await backup.media[2]!.blob.text()).toBe("front.webp");
    expect(summarize(backup).videos).toBe(2);
  });

  it("names the file with a zero-padded local date and time", () => {
    expect(backupFilename(new Date(2027, 0, 2, 3, 4))).toBe("troupe-backup-2027-01-02-0304.tar");
  });

  it("refuses other files, newer formats and incomplete backups, in words", async () => {
    await expect(unpackBackup(new Blob(["hello".repeat(200)]))).rejects.toThrow("This file is not a Troupe backup.");
    const other = writeTar([{ name: "notes.txt", data: new Blob(["hi"]) }]);
    await expect(unpackBackup(other)).rejects.toThrow("This file is not a Troupe backup.");

    const { blob } = packBackup({ database, media, now });
    const entries = await readTar(blob);
    const manifest = JSON.parse(await entries[0]!.data.text()) as Record<string, unknown>;
    const newer = writeTar([
      { name: "troupe-backup.json", data: new Blob([JSON.stringify({ ...manifest, version: 2 })]) },
      ...entries.slice(1),
    ]);
    await expect(unpackBackup(newer)).rejects.toThrow(/newer version of Troupe/);
    const missing = writeTar(entries.slice(0, 2));
    await expect(unpackBackup(missing)).rejects.toThrow(/incomplete/);
    const damaged = writeTar([
      { name: "troupe-backup.json", data: new Blob([JSON.stringify({ ...manifest, database: { tables: {} } })]) },
    ]);
    await expect(unpackBackup(damaged)).rejects.toThrow(/damaged/);
  });

  it("accepts only the video types the studio stores, and sane ids", () => {
    const manifest = (patch: Record<string, unknown> = {}, file: Record<string, unknown> = {}) => ({
      format: "troupe-backup",
      version: 1,
      createdAt: now.toISOString(),
      database,
      media: [
        {
          id: "6f1c1a52-3a0e-4f0e-9a51-1b0d7c2f4e10",
          storagePath: "browser/a.mp4",
          type: "video/mp4",
          size: 10,
          ...file,
        },
      ],
      ...patch,
    });
    expect(checkManifest(manifest()).media[0]!.type).toBe("video/mp4");
    expect(checkManifest(manifest({}, { type: "video/webm" })).media[0]!.type).toBe("video/webm");
    // Served from the studio's own origin, an HTML or SVG file could run as a page there.
    for (const type of ["text/html", "image/svg+xml", "application/javascript", "", "video/mp4; charset=x"]) {
      expect(() => checkManifest(manifest({}, { type })), type).toThrow(/damaged/);
    }
    for (const id of [
      "../sw.js",
      "a/b",
      "",
      "x".repeat(200),
      // Only the exact path of an actor's picture may hold slashes.
      "custom-actors/../sw.js",
      "custom-actors/a1/v1/../../../sw.js",
      "custom-actors/a1/v1/page.html",
      "custom-actors/a1/v1/front.webp/x",
      "custom-actors/a1/front.webp",
      "x/custom-actors/a1/v1/front.webp",
      `custom-actors/${"a".repeat(100)}/v1/front.webp`,
    ])
      expect(() => checkManifest(manifest({}, { id })), id).toThrow(/damaged/);
    for (const version of [0, -1, 1.5, "1", null])
      expect(() => checkManifest(manifest({ version })), String(version)).toThrow(/not a Troupe backup|damaged/);
    expect(() => checkManifest(manifest({ version: 2 }))).toThrow(/newer version of Troupe/);
  });

  it("refuses a backup made by a build with migrations this one does not have, before anything is written", async () => {
    const backup = await unpackBackup(packBackup({ database, media, now }).blob);
    expect(() => checkMigrations(backup, ["0000_init.sql", "0001_more.sql", "0002_later.sql"])).not.toThrow();
    expect(() => checkMigrations(backup, ["0000_init.sql"])).toThrow(BackupTooNewError);
  });
});
