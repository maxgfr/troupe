import type { UnkeptRender } from "~/app/_components/edition";

// The finished renders whose video this browser would not store (no room
// left, most often), as the last attempt found them. Their jobs keep the
// video (pruneJobs in ./jobs.ts), so nothing is lost and the next attempt
// may store it; until then no page may offer them as ready.

let unkept: readonly UnkeptRender[] = [];
const listeners = new Set<() => void>();

export const unkeptRenders = (): readonly UnkeptRender[] => unkept;

export function subscribeToUnkept(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setUnkept(renders: readonly UnkeptRender[]): void {
  if (renders.length === 0 && unkept.length === 0) return;
  unkept = renders;
  for (const listener of listeners) listener();
}
