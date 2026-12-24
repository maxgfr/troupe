import { CONVERSATION_PREFIX } from "~/app/(app)/assistant/saved";
import { MEDIA_MEMORY_KEY, MEMORY_KEY } from "~/app/(app)/shots/shot-settings";
import type { LocalData } from "~/app/_components/edition";
import {
  clearMediaFiles,
  deleteMediaFiles,
  mediaFileIds,
  readMediaFiles,
  saveMediaFile,
  saveMediaFiles,
  type MediaFile,
} from "../media";
import { clearJobs } from "../render/jobs";
import { forgetBrowserSecretKey } from "../shims/secrets";
import { checkMigrations, packBackup, summarize, unpackBackup, type Backup } from "./backup";
import { storage } from "./storage";

// All of the browser edition's data, which lives in this browser alone:
// the database (site/src/db), the renders (site/src/media.ts), the render
// jobs (site/src/render/jobs.ts) and the drafts in localStorage. Deleting or importing reloads every open
// tab of the studio onto the result.

// The database and its migrations load when first needed, not with the shell
// (Settings' panel imports this module).
const database = () => import("../db/client");

const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("troupe-local-data");

channel?.addEventListener("message", (event) => {
  if (event.data === "replaced") window.location.reload();
});

function reopen() {
  channel?.postMessage("replaced");
  window.location.assign(`${import.meta.env.BASE_URL}app/dashboard`);
}

// An import, a deletion and the clean-up of unreferenced files never
// overlap, in any tab: the import stores files before the database refers to
// them, and a deletion must not empty the studio under either.
const DATA_LOCK = "troupe-local-data";

export function withDataLock<T>(run: () => Promise<T>): Promise<T> {
  // The lock API resolves with what the callback resolves with.
  return navigator.locks ? (navigator.locks.request(DATA_LOCK, run) as unknown as Promise<T>) : run();
}

// What was written in the studio and kept in localStorage: the assistant's
// conversations (one per workspace) and the drafts of the Shots composers.
// Only these keys, by name: other sites can share the origin (a github.io one). The theme
// and the dismissed note are choices about the display, and stay.
function forgetWriting() {
  let keys: string[];
  try {
    keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? "");
  } catch {
    return; // No storage in this browser: nothing was kept.
  }
  for (const key of keys) {
    if (key.startsWith(CONVERSATION_PREFIX) || key === MEMORY_KEY || key === MEDIA_MEMORY_KEY)
      localStorage.removeItem(key);
  }
}

// What public/move.html keeps of a copy from the site's old address until all of
// it is in place: a database and a folder. An interrupted copy leaves them.
const MOVE_STAGING = "move-copy";

async function clearMoveStaging(): Promise<void> {
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(MOVE_STAGING);
    // Blocked: that page is open in another tab, and the deletion waits for it to close.
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  });
  try {
    await (await navigator.storage.getDirectory()).removeEntry(MOVE_STAGING, { recursive: true });
  } catch {
    // No such folder, or no private file system in this browser.
  }
}

async function deleteAll(): Promise<void> {
  await withDataLock(async () => {
    await (await database()).resetDatabase();
    await clearMediaFiles();
    await clearJobs();
    await clearMoveStaging();
    // The saved API keys go with everything else.
    await forgetBrowserSecretKey();
    forgetWriting();
  });
  reopen();
}

async function exportBackup() {
  const { browserDatabase, snapshotDatabase } = await database();
  const snapshot = await snapshotDatabase();
  // Before the stored files: one stored meanwhile leaves its job for them.
  const { unstoredRenders } = await import("../render/ingest");
  const unstored = await unstoredRenders((await browserDatabase()).db);
  const media = await readMediaFiles();
  const stored = new Set(media.map((file) => file.id));
  return packBackup({ database: snapshot, media: [...media, ...unstored.filter((file) => !stored.has(file.id))] });
}

// Until the database commits, nothing that was here changes: the backup's
// new files go in first, all or none (a device without room fails here), and
// come out again if the database refuses the backup. A file it shares with
// this browser (the same asset id) is only replaced once the database has
// committed. Then the clean-up; whatever happens to it, every tab reloads onto
// the restored studio, and pruneUnreferencedMedia finishes the job.
export async function restoreBackup(backup: Backup): Promise<void> {
  await withDataLock(async () => {
    const before = new Set(await mediaFileIds());
    const added = backup.media.filter((file) => !before.has(file.id));
    await saveMediaFiles(added);
    try {
      await (await database()).restoreDatabase(backup.database);
    } catch (error) {
      await deleteMediaFiles(added.map((file) => file.id)).catch((cleanup: unknown) =>
        console.warn("The backup's files could not be taken out again:", cleanup),
      );
      throw error;
    }
    try {
      const incoming = new Set(backup.media.map((file) => file.id));
      await saveMediaFiles(backup.media.filter((file) => before.has(file.id)));
      await deleteMediaFiles([...before].filter((id) => !incoming.has(id)));
      // Jobs belonged to the replaced studio; a render it had running shows as
      // no longer in this browser, with Relaunch.
      await clearJobs();
    } catch (error) {
      console.warn("The backup was imported; old files are cleared on the next start:", error);
    }
  });
  reopen();
}

// Files the studio does not refer to: left by an import cut short (a closed tab)
// or a deletion that did not finish. The ids are read before the database,
// and a render's file is only stored after its asset is recorded, so a file
// stored meanwhile is never taken for a leftover.
export async function pruneUnreferencedMedia(): Promise<void> {
  try {
    await withDataLock(async () => {
      const stored = await mediaFileIds();
      if (stored.length === 0) return;
      const referenced = await (await database()).referencedMediaIds(stored);
      await deleteMediaFiles(stored.filter((id) => !referenced.has(id)));
    });
  } catch (error) {
    console.warn("Unused video files could not be cleared:", error);
  }
}

// A file that must be stored before the database can record it (a library
// upload: the analysis reads it as soon as it is recorded). Held under the
// data lock from storing to recording, so another tab's clean-up never sees
// it stored and unrecorded; taken out again when the recording fails.
export async function storeWhileRecording<T>(file: MediaFile, record: () => Promise<T>): Promise<T> {
  return withDataLock(async () => {
    await saveMediaFile(file);
    try {
      return await record();
    } catch (error) {
      await deleteMediaFiles([file.id]).catch(() => {});
      throw error;
    }
  });
}

export const localData: LocalData = {
  deleteAll,
  exportBackup,
  async readBackup(file) {
    const backup = await unpackBackup(file);
    const { MIGRATIONS } = await import("../db/migrations");
    checkMigrations(
      backup,
      MIGRATIONS.map((migration) => migration.name),
    );
    return { summary: summarize(backup), restore: () => restoreBackup(backup) };
  },
  storage,
};
