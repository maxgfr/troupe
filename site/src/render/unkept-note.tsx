import { useState } from "react";

import type { UnkeptRender } from "~/app/_components/edition";
import { Button } from "~/app/_components/ui";

// Above every page while a finished video could not be stored: what is
// missing, what to do about it, and another try.
export function UnkeptNote({ renders, retry }: { renders: readonly UnkeptRender[]; retry: () => Promise<void> }) {
  const [trying, setTrying] = useState(false);
  if (renders.length === 0) return null;
  const one = renders.length === 1;
  const full = renders.some((render) => render.full);
  return (
    <div role="alert" className="mb-6 flex flex-wrap items-center gap-3 rounded-xl bg-danger/10 px-4 py-3 text-sm">
      <p className="min-w-0 flex-1 basis-72 text-pretty">
        {one ? "A finished video is not stored yet: " : `${renders.length} finished videos are not stored yet: `}
        {full ? "this browser has no room left for " : "this browser could not write "}
        {one ? "it. " : "them. "}
        {full ? "Free some space, in Settings or on this device, then try again. " : "Try again. "}
        There is no need to render again.
      </p>
      <Button
        size="sm"
        disabled={trying}
        onClick={() => {
          setTrying(true);
          void retry().finally(() => setTrying(false));
        }}
      >
        {trying ? "Trying…" : "Try again"}
      </Button>
    </div>
  );
}
