"use client";

import { errorText } from "~/app/_components/errors";
import { Suspense, use, useState } from "react";
import { useSearchParams } from "next/navigation";

import { api } from "~/trpc/react";
import { useWorkspace } from "~/app/_components/workspace-context";
import { downloadUrl, renderFileName } from "~/app/_components/download-name";
import { useIsUnkept } from "~/app/_components/edition";
import { DownloadIcon } from "~/app/_components/icons";
import { Button, EmptyState, ErrorNote, SignedOutNotice, SkeletonRows, buttonClass } from "~/app/_components/ui";
import { ProjectHeader } from "../project-header";
import { ProjectGate } from "../project-gate";
import { platformName } from "~/modules/studio/platforms";
import {
  CaptionFields,
  DisclosurePanel,
  PLATFORMS,
  PlatformPreset,
  RenderPicker,
  type Platform,
} from "./export-sections";

// Export: platform preset, caption/hashtags, and the AI disclosure —
// compliance leaves WITH the file, it is not homework. The page composes the
// named panels from export-sections.tsx. ?render=<id> preselects a render
// (the project page links here from its newest video).
export default function ExportPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = use(params);
  // useSearchParams needs a Suspense boundary in the app router.
  return (
    <ProjectGate projectId={projectId}>
      <Suspense fallback={null}>
        <ExportForm projectId={projectId} />
      </Suspense>
    </ProjectGate>
  );
}

function ExportForm({ projectId }: { projectId: string }) {
  const workspace = useWorkspace();
  const enabled = workspace.status === "ready";
  const searchParams = useSearchParams();
  const [platformChoice, setPlatform] = useState<Platform | null>(null);
  const [generationId, setGenerationId] = useState<string | null>(searchParams.get("render"));
  const [caption, setCaption] = useState("");
  const [hashtags, setHashtags] = useState("#ad #AIgenerated");
  const [confirmed, setConfirmed] = useState(false);
  const [keepFormat, setKeepFormat] = useState(false);

  const project = api.studio.getProject.useQuery({ projectId }, { enabled, retry: false });
  const generations = api.generation.forProject.useQuery({ projectId }, { enabled, retry: false });
  const isUnkept = useIsUnkept();
  const completed = (generations.data ?? []).filter((g) => g.status === "completed" && !isUnkept(g.outputAssetUrl));
  const chosen = completed.find((g) => g.id === generationId)?.id ?? completed[0]?.id ?? null;
  const chosenRender = completed.find((g) => g.id === chosen);
  // The project's own platform, until another preset is picked.
  const projectPlatform = PLATFORMS.find((p) => p === project.data?.platform);
  const platform: Platform = platformChoice ?? projectPlatform ?? "tiktok";

  const specs = api.export.checkSpecs.useQuery(
    { projectId, generationId: chosen ?? "", platform },
    { enabled: enabled && Boolean(chosen), retry: false },
  );
  const utils = api.useUtils();
  const create = api.export.create.useMutation({
    // The exported render turns final in the timeline.
    onSuccess: () => utils.generation.forProject.invalidate({ projectId }),
  });
  const specsMismatch = Boolean(specs.data && typeof specs.data === "object" && "ok" in specs.data && !specs.data.ok);
  // Any change after an export starts a new one: the form, not the download,
  // is the thing to act on again. While one is being made nothing changes, or
  // the download would not be of what was exported.
  const edit =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      if (create.isPending) return;
      if (create.isSuccess) create.reset?.();
      set(value);
    };

  if (workspace.status === "unauthenticated") {
    return (
      <>
        <ProjectHeader projectId={projectId} tab="export" />
        <SignedOutNotice />
      </>
    );
  }

  const exported = create.isSuccess && chosenRender?.outputAssetUrl;
  return (
    <>
      <ProjectHeader projectId={projectId} tab="export" />

      {workspace.status === "loading" || (enabled && generations.isPending) ? (
        <SkeletonRows rows={4} />
      ) : generations.error ? (
        <ErrorNote>The renders failed to load: {errorText(generations.error)}</ErrorNote>
      ) : completed.length === 0 ? (
        <EmptyState
          title="Nothing to export yet"
          body="Render a video on the Video tab first, then come back to download it here."
          cta={{ label: "Go to the Video tab", href: `/projects/${projectId}` }}
        />
      ) : (
        <form
          className="max-w-2xl space-y-8"
          onSubmit={(e) => {
            e.preventDefault();
            if (!workspace.workspaceId || !chosen) return;
            create.mutate({
              projectId,
              generationId: chosen,
              platform,
              caption,
              hashtags: hashtags.split(/\s+/).filter(Boolean),
              qualityConfirmed: confirmed,
              acknowledgeSpecMismatch: keepFormat,
            });
          }}
        >
          <p className="-mt-2 max-w-[65ch] text-pretty text-sm text-muted">
            Pick the render, check it against the platform, and download it with its caption. The AI label is set when
            you publish.
          </p>
          <RenderPicker
            completed={completed}
            chosen={chosen}
            onChoose={edit((id: string) => {
              setGenerationId(id);
              setConfirmed(false);
              setKeepFormat(false);
            })}
          />

          <PlatformPreset
            platform={platform}
            onPick={edit((value: Platform) => {
              setPlatform(value);
              setKeepFormat(false);
            })}
            specsMismatch={specsMismatch}
          />

          {specsMismatch ? (
            <label className="flex items-start gap-2.5 text-sm">
              <input
                type="checkbox"
                checked={keepFormat}
                onChange={(event) => edit(setKeepFormat)(event.target.checked)}
                className="mt-0.5 size-4 accent-[var(--troupe-color-primary)]"
              />
              <span>Keep the original video format. I will crop it separately if needed.</span>
            </label>
          ) : null}
          {specs.error ? <ErrorNote>{errorText(specs.error)}</ErrorNote> : null}

          <CaptionFields
            caption={caption}
            hashtags={hashtags}
            onCaption={edit(setCaption)}
            onHashtags={edit(setHashtags)}
          />

          <DisclosurePanel platform={platform} />

          <label className="flex items-start gap-2.5 text-sm">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) =>
                edit((checked: boolean) => {
                  setConfirmed(checked);
                  // The one checked, even when a newer render finishes meanwhile.
                  setGenerationId(chosen);
                })(e.target.checked)
              }
              className="mt-0.5 size-4 accent-[var(--troupe-color-primary)]"
            />
            <span>I have checked the video and am ready to download it.</span>
          </label>

          {create.error ? <ErrorNote>{errorText(create.error)}</ErrorNote> : null}

          {/* One primary action at a time: create the export, then download it. */}
          {exported ? (
            <div
              role="status"
              className="space-y-3 rounded-2xl bg-success/10 px-5 py-4 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--troupe-color-success)_40%,transparent)]"
            >
              <p className="text-sm">
                Export saved for {platformName(platform)}. This render is now marked final. Download it, then paste your
                caption when you publish.
              </p>
              <a
                href={downloadUrl(
                  chosenRender.outputAssetUrl!,
                  renderFileName({
                    project: project.data?.title,
                    model: chosenRender.modelLabel ?? chosenRender.modelId,
                    createdAt: chosenRender.createdAt,
                  }),
                )}
                className={buttonClass({ variant: "primary", size: "lg" })}
              >
                <DownloadIcon className="size-4" />
                Download MP4
              </a>
            </div>
          ) : (
            <Button
              type="submit"
              variant="primary"
              size="lg"
              disabled={
                create.isPending ||
                !confirmed ||
                specs.isPending ||
                Boolean(specs.error) ||
                (specsMismatch && !keepFormat)
              }
            >
              {create.isPending ? "Exporting…" : "Create export"}
            </Button>
          )}
        </form>
      )}
    </>
  );
}
