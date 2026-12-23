import { Suspense, useMemo, useSyncExternalStore } from "react";

import { AppShell } from "~/app/_components/app-shell";
import { EditionProvider, type Edition } from "~/app/_components/edition";
import { SkeletonRows } from "~/app/_components/ui";
import { WorkspaceProvider } from "~/app/_components/workspace-context";
import { browserChat } from "./chat/ui";
import { localData } from "./data/local-data";
import { browserLibrary } from "./library/uploader";
import { browserRendering } from "./render/ui";
import { subscribeToUnkept, unkeptRenders } from "./render/unkept";
import { UnkeptNote } from "./render/unkept-note";
import { BrowserTRPCProvider } from "./trpc";

// src/app/(app)/layout.tsx for the browser edition: the same shell around the
// same pages, with the router and database of this browser behind them.

const BROWSER_EDITION = {
  kind: "browser",
  data: localData,
  rendering: browserRendering,
  chat: browserChat,
  library: browserLibrary,
} satisfies Edition;

const storeAgain = () => import("./server-link").then((server) => server.keepRecordedRenders());

export function BrowserLayout({ children }: { children: React.ReactNode }) {
  const unkept = useSyncExternalStore(subscribeToUnkept, unkeptRenders);
  const edition = useMemo<Edition>(
    () => ({ ...BROWSER_EDITION, rendering: { ...browserRendering, unkept } }),
    [unkept],
  );
  return (
    <BrowserTRPCProvider>
      <EditionProvider value={edition}>
        <WorkspaceProvider>
          <AppShell>
            <UnkeptNote renders={unkept} retry={storeAgain} />
            {/* While a page's code loads, the shape of a page. */}
            <Suspense fallback={<SkeletonRows rows={4} />}>{children}</Suspense>
          </AppShell>
        </WorkspaceProvider>
      </EditionProvider>
    </BrowserTRPCProvider>
  );
}

// Any other address: the studio's own not-found page.
export { NotFoundPage as NotFound } from "~/app/_components/not-found-page";
