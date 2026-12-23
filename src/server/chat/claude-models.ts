// What each Claude model accepts, for the parts of a request the chat may
// send. From Anthropic's API reference (models, structured outputs, effort,
// refusals and fallback), as of 2026-09. The current models have no dated
// ids; the older ones are listed under both their alias and dated id. A model missing here gets none of
// them: an unknown id is sent only what every model takes, and the JSON
// schema goes in the prompt instead. No model is sent a temperature: the API
// version the SDK asks for (2026-10-21) refuses sampling settings on all of them.

export interface ClaudeCapabilities {
  // output_config.format with a JSON schema.
  structuredOutputs: boolean;
  // output_config.effort ("low" is valid on every model that has effort).
  effort: boolean;
  // fallbacks: "default" under the server-side-fallback-2026-07-01 beta.
  serverFallback: boolean;
}

const caps = (structuredOutputs: boolean, effort: boolean, serverFallback: boolean): ClaudeCapabilities => ({
  structuredOutputs,
  effort,
  serverFallback,
});

export const CLAUDE_MODELS: Readonly<Record<string, ClaudeCapabilities>> = {
  "claude-fable-5-1": caps(true, true, true),
  "claude-mythos-5-1": caps(true, true, true),
  "claude-fable-5": caps(true, true, true),
  // Runs no safety classifiers, so it never declines: nothing to fall back from.
  "claude-mythos-5": caps(true, true, false),
  "claude-opus-5-5": caps(true, true, true),
  "claude-opus-5": caps(true, true, true),
  "claude-sonnet-5-5": caps(true, true, true),
  "claude-sonnet-5": caps(true, true, false),
  "claude-opus-4-8": caps(true, true, false),
  // Structured outputs are not listed for 4.7, 4.6 and Sonnet 4.6: the schema
  // goes in the prompt there.
  "claude-opus-4-7": caps(false, true, false),
  "claude-opus-4-6": caps(false, true, false),
  "claude-sonnet-4-6": caps(false, true, false),
  "claude-haiku-4-5": caps(true, false, false),
  "claude-haiku-4-5-20251001": caps(true, false, false),
  "claude-opus-4-5": caps(true, true, false),
  "claude-opus-4-5-20251101": caps(true, true, false),
  "claude-sonnet-4-5": caps(false, false, false),
  "claude-sonnet-4-5-20250929": caps(false, false, false),
  // Not claude-opus-4-1: Anthropic retired it on 2026-08-05.
};

const NOTHING_EXTRA = caps(false, false, false);

export function claudeCapabilities(model: string): ClaudeCapabilities {
  return CLAUDE_MODELS[model] ?? NOTHING_EXTRA;
}
