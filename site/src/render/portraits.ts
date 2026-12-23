import { isCustomPicture } from "~/modules/actors/pictures";
import type { PortraitShot, ScenePortraits } from "~/modules/scene";
import { readMediaFile } from "../media";

// The actor's pictures for the browser renderer: the site serves the cast at
// <base>actors/<slug>/v<version>/<file> (site/vite-plugins.ts, actorPortraits),
// the same paths Troupe stores. The pictures of an actor made in this browser
// are in its own storage, under their path (site/src/shims/actor-pictures.ts),
// at no address a worker could fetch. A picture that does not load is left
// out: the card falls back to the front portrait, then to the initials.
async function readPicture(path: string, base: string): Promise<Blob> {
  if (isCustomPicture(path)) {
    const file = await readMediaFile(path);
    if (!file) throw new Error("it is no longer in this browser");
    return file.blob;
  }
  const response = await fetch(`${base}${path}`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.blob();
}

export async function loadPortraits(
  paths: Record<string, string> | undefined,
  shots: PortraitShot[],
  base: string,
): Promise<ScenePortraits<ImageBitmap>> {
  const portraits: ScenePortraits<ImageBitmap> = {};
  await Promise.all(
    shots.map(async (shot) => {
      const path = paths?.[shot];
      if (!path) return;
      try {
        portraits[shot] = await createImageBitmap(await readPicture(path, base));
      } catch (error) {
        console.warn(`The ${shot} portrait (${path}) did not load:`, error);
      }
    }),
  );
  return portraits;
}
