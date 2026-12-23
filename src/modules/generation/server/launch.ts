import { and, eq } from "drizzle-orm";

import type { Db } from "~/server/db/types";
import { projects } from "~/modules/studio/server/schema";
import { libraryVoice } from "~/modules/actors/server/catalog";
import { actorAssets, actors } from "~/modules/actors/server/schema";
import { assertScriptFitsClip, getScript, lockScript } from "~/modules/script";
import {
  AdapterError,
  compilePrompt,
  validateRequest,
  type CreateJobRequest,
  type JobActor,
  type JobScript,
  type ModelCapabilities,
  type VideoProviderAdapter,
} from "./adapter";
import { generations } from "./schema";
import { watchGeneration } from "./orchestrator";

export interface LaunchInput {
  projectId: string;
  scriptId: string;
  adapter: VideoProviderAdapter;
  tier: "draft" | "final";
  durationS: number;
  resolution: string;
  // How long the job may stay unfinished (default 30 minutes).
  timeoutS?: number;
  // Price × duration from the model catalog; recorded as an estimate.
  estimatedCostUsd?: number | null;
  // Defaults to on whenever the model can speak.
  audio?: boolean;
  language?: string;
  // The failed render this launch tries again.
  parentGenerationId?: string;
}

// Sound is a choice only on a model that offers one. It is kept with the
// render, so trying it again asks for the same thing (chosenAudio).
function audioChoice(caps: ModelCapabilities, audio: boolean | undefined): { options?: { audio: boolean } } {
  return caps.audio === "optional" && audio !== undefined ? { options: { audio } } : {};
}

// The sound asked for when a video was launched; undefined for the model's
// own default, and for renders launched before the choice was kept.
export function chosenAudio(
  adapter: VideoProviderAdapter,
  options: Record<string, unknown> | null,
): boolean | undefined {
  return adapter.capabilities().audio === "optional" && typeof options?.audio === "boolean" ? options.audio : undefined;
}

// How a video model is told what the actor looks like.
function actorLook(actor: { gender: string; ageRange: string; style: string }): string {
  return `adult, ${actor.gender}, ${actor.ageRange}, ${actor.style} style`;
}

// An actor a photo or voice shot may use: active, and the studio's or this
// workspace's. Their look for a photo (and their front picture, for a model
// that draws from one), their delivery for a voice.
export async function shotActor(db: Db, actorId: string, workspaceId: string) {
  const [actor] = await db.select().from(actors).where(eq(actors.id, actorId)).limit(1);
  const visible = actor && (actor.workspaceId === null || actor.workspaceId === workspaceId);
  if (!visible || actor!.status !== "active")
    throw new AdapterError("ACTOR_UNAVAILABLE", "This actor is no longer available. Choose another one.");
  const job = await jobActorFor(db, actor!);
  return {
    look: `${actor!.name}, ${actorLook(actor!)}`,
    voiceProfile: actor!.voiceProfile,
    frontPicture: job.portraits?.front ?? null,
  };
}

// The actor as a job carries them: their voice, and the pictures of their
// current set keyed by shot (the file's name without its extension).
async function jobActorFor(db: Db, actor: typeof actors.$inferSelect): Promise<JobActor> {
  const pictures = await db
    .select({ storagePath: actorAssets.storagePath })
    .from(actorAssets)
    .where(and(eq(actorAssets.actorId, actor.id), eq(actorAssets.version, actor.assetVersion)));
  const portraits = Object.fromEntries(
    pictures.map((p) => [p.storagePath.replace(/^.*\//, "").replace(/\.[^.]+$/, ""), p.storagePath]),
  );
  const voice = actor.workspaceId === null && actor.kind === "library" ? libraryVoice(actor) : undefined;
  return {
    id: actor.id,
    name: actor.name,
    gender: actor.gender,
    ageRange: actor.ageRange,
    voiceProfile: actor.voiceProfile,
    ...(voice ? { voice } : {}),
    ...(pictures.length > 0 ? { portraits } : {}),
  };
}

// Validate everything and compile the prompt; nothing is written or sent yet.
export async function prepareGeneration(db: Db, input: LaunchInput) {
  const [project] = await db.select().from(projects).where(eq(projects.id, input.projectId)).limit(1);
  if (!project) throw new Error("This project no longer exists.");

  const caps = input.adapter.capabilities();
  const audio = input.audio ?? caps.audio !== "none";
  validateRequest(caps, {
    aspectRatio: project.format,
    resolution: input.resolution,
    durationS: input.durationS,
    audio,
  });

  const script = await getScript(db, input.scriptId);
  if (script.projectId !== project.id) throw new Error("This script belongs to another project.");
  // Refuse a script whose spoken duration exceeds the clip BEFORE any provider call.
  assertScriptFitsClip(script, { clipLengthS: input.durationS });
  if (!project.actorId) throw new Error("Choose an actor for this project before launching.");
  const [actor] = await db.select().from(actors).where(eq(actors.id, project.actorId)).limit(1);
  if (!actor) throw new Error("The actor chosen for this project no longer exists. Choose another one.");

  const language = input.language ?? project.language;
  const prompt = compilePrompt({
    lines: script.lines,
    voiceProfile: `${actor.voiceProfile}. Appearance: ${actorLook(actor)}`,
    language,
  });
  const jobScript: JobScript = {
    lines: script.lines.map(({ role, text, emotion }) => ({ role, text, emotion })),
    actor: await jobActorFor(db, actor),
    language,
  };

  return {
    adapter: input.adapter,
    timeoutS: input.timeoutS,
    record: {
      projectId: input.projectId,
      modelKey: input.adapter.modelKey,
      provider: input.adapter.family,
      modelId: input.adapter.modelId,
      inputMode: "text" as const,
      tier: input.tier,
      scriptId: input.scriptId,
      actorId: actor.id,
      actorAssetVersion: actor.assetVersion,
      prompt,
      aspectRatio: project.format,
      durationS: input.durationS,
      resolution: input.resolution,
      language: input.language,
      ...(input.parentGenerationId ? { parentGenerationId: input.parentGenerationId } : {}),
      ...audioChoice(caps, input.audio),
      ...(input.estimatedCostUsd != null
        ? { costUsd: String(input.estimatedCostUsd), costSource: "estimate" as const }
        : {}),
    },
    request: {
      prompt,
      aspectRatio: project.format,
      durationS: input.durationS,
      resolution: input.resolution,
      audio,
      script: jobScript,
    },
  };
}

// Preparation can be completed for a whole comparison before any paid call.
export async function submitGeneration(
  db: Db,
  gen: typeof generations.$inferSelect,
  prepared: { adapter: VideoProviderAdapter; timeoutS?: number; request: CreateJobRequest },
) {
  let providerJobId: string;
  try {
    ({ providerJobId } = await prepared.adapter.createJob(prepared.request));
  } catch (error) {
    const known = error instanceof AdapterError;
    const [failed] = await db
      .update(generations)
      .set({
        status: "failed",
        errorCode: known ? error.code : "SUBMIT_FAILED",
        errorDetail: known ? error.detail : "The model did not accept the job. Check its settings and try again.",
        // Nothing was rendered, so nothing was spent.
        costUsd: null,
        costSource: null,
      })
      .where(eq(generations.id, gen.id))
      .returning();
    return failed!;
  }
  // A database failure after acceptance must never masquerade as a refused
  // submission or cause another paid request. Retry only this database write.
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        const [row] = await tx
          .update(generations)
          .set({ providerJobId, status: "in_progress" })
          .where(eq(generations.id, gen.id))
          .returning();
        await watchGeneration(tx as unknown as Db, {
          generationId: gen.id,
          modelKey: gen.modelKey,
          providerJobId,
          timeoutS: prepared.timeoutS,
          pollEveryS: prepared.adapter.pollEveryS,
        });
        return row!;
      });
    } catch (error) {
      if (attempt >= 2) throw error;
    }
  }
}

export async function launchGeneration(db: Db, input: LaunchInput) {
  // The version is read and recorded together, under a share lock.
  const { prepared, gen } = await db.transaction(async (tx) => {
    const conn = tx as unknown as Db;
    await lockScript(conn, input.scriptId, "share");
    const prepared = await prepareGeneration(conn, input);
    const [gen] = await tx.insert(generations).values(prepared.record).returning();
    if (!gen) throw new Error("generation insert returned no row");
    return { prepared, gen };
  });
  return submitGeneration(db, gen, prepared);
}

export interface ShotInput {
  // The workspace's hidden Shots project (ensureShotsProject).
  projectId: string;
  // The shot as the user described it; sent to the model as is.
  text: string;
  adapter: VideoProviderAdapter;
  aspectRatio: string;
  durationS: number;
  resolution: string;
  audio?: boolean;
  // Optional: described in the prompt, the way a project's actor is.
  actorId?: string | null;
  timeoutS?: number;
  estimatedCostUsd?: number | null;
  parentGenerationId?: string;
}

// A free-form render from the Shots page: no script, the format chosen per
// launch. Validated like a project launch; nothing is written or sent yet.
export async function prepareShot(db: Db, input: ShotInput) {
  const [project] = await db.select().from(projects).where(eq(projects.id, input.projectId)).limit(1);
  if (!project) throw new Error("This project no longer exists.");
  const text = input.text.trim();
  if (!text) throw new AdapterError("EMPTY_SHOT", "Describe the shot before launching it.");

  const caps = input.adapter.capabilities();
  const audio = input.audio ?? caps.audio !== "none";
  validateRequest(caps, {
    aspectRatio: input.aspectRatio,
    resolution: input.resolution,
    durationS: input.durationS,
    audio,
  });

  let actor: typeof actors.$inferSelect | undefined;
  if (input.actorId) {
    [actor] = await db.select().from(actors).where(eq(actors.id, input.actorId)).limit(1);
    const visible = actor && (actor.workspaceId === null || actor.workspaceId === project.workspaceId);
    if (!visible || actor!.status !== "active")
      throw new AdapterError("ACTOR_UNAVAILABLE", "This actor is no longer available. Choose another one.");
  }
  if (!actor && input.adapter.needsActor)
    throw new AdapterError("ACTOR_REQUIRED", "This model animates an actor's picture. Choose an actor for the shot.");
  const prompt = actor
    ? `${text}\n\nOn screen: ${actor.name}, ${actorLook(actor)}. Voice: ${actor.voiceProfile}.`
    : text;
  const jobActor = actor ? await jobActorFor(db, actor) : undefined;

  return {
    adapter: input.adapter,
    timeoutS: input.timeoutS,
    record: {
      projectId: input.projectId,
      modelKey: input.adapter.modelKey,
      provider: input.adapter.family,
      modelId: input.adapter.modelId,
      inputMode: "text" as const,
      tier: "draft" as const,
      actorId: actor?.id ?? null,
      actorAssetVersion: actor?.assetVersion ?? null,
      prompt,
      aspectRatio: input.aspectRatio,
      durationS: input.durationS,
      resolution: input.resolution,
      ...(input.parentGenerationId ? { parentGenerationId: input.parentGenerationId } : {}),
      ...audioChoice(caps, input.audio),
      ...(input.estimatedCostUsd != null
        ? { costUsd: String(input.estimatedCostUsd), costSource: "estimate" as const }
        : {}),
    },
    request: {
      prompt,
      aspectRatio: input.aspectRatio,
      durationS: input.durationS,
      resolution: input.resolution,
      audio,
      shotText: text,
      ...(jobActor ? { actor: jobActor } : {}),
    } satisfies CreateJobRequest,
  };
}

// Insert the render, then submit it: the same path as a project launch.
export async function launchShot(db: Db, input: ShotInput) {
  const prepared = await prepareShot(db, input);
  const [gen] = await db.insert(generations).values(prepared.record).returning();
  if (!gen) throw new Error("generation insert returned no row");
  return submitGeneration(db, gen, prepared);
}
