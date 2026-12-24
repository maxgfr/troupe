// The assistant's conversation, kept in this browser (localStorage), one per
// workspace.

export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type Message =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
export type Pending = {
  toolCallId: string;
  tool: string;
  summary: string;
  estimatedCostUsd: number | null;
  // What the summary was made from, sent back with Confirm as it came.
  basis?: string;
  // It is not what was confirmed a moment ago any more.
  changed?: boolean;
  // Confirm was pressed and no answer has come back: it may have run.
  confirmed?: boolean;
};
export type Conversation = { messages: Message[]; pending: Pending | null };

export const CONVERSATION_PREFIX = "troupe-assistant:";
export const storageKey = (workspaceId: string) => `${CONVERSATION_PREFIX}${workspaceId}`;

// Fired in this page when an answer was saved, which "storage" (other tabs
// only) does not do.
const SAVED = "troupe-assistant-saved";

export function readSaved(workspaceId: string): Conversation {
  try {
    const raw = localStorage.getItem(storageKey(workspaceId));
    const parsed = raw ? (JSON.parse(raw) as { messages?: Message[]; pending?: Pending | null }) : null;
    return { messages: Array.isArray(parsed?.messages) ? parsed.messages : [], pending: parsed?.pending ?? null };
  } catch {
    return { messages: [], pending: null };
  }
}

export function save(workspaceId: string, conversation: Conversation): boolean {
  try {
    localStorage.setItem(storageKey(workspaceId), JSON.stringify(conversation));
    return true;
  } catch {
    // Storage full or off: the conversation lasts as long as the page.
    return false;
  }
}

// Whether an answer (the whole conversation, longer by it) goes on from the
// one saved now, not from one that "New" or another tab has replaced since.
export function continuesSaved(workspaceId: string, answered: Message[]): boolean {
  const { messages } = readSaved(workspaceId);
  return (
    messages.length > 0 && messages.every((m, i) => m.role === answered[i]?.role && m.content === answered[i]?.content)
  );
}

// An answer is saved as it arrives, whether or not the page that asked is
// still open: what ran is then never offered for confirmation again.
export function saveAnswer(workspaceId: string, conversation: Conversation): void {
  if (save(workspaceId, conversation)) window.dispatchEvent(new Event(SAVED));
}

// Calls back when the conversation was saved elsewhere: by another tab, or
// for a page left and opened again before the answer came.
export function onSavedElsewhere(workspaceId: string, read: (conversation: Conversation) => void): () => void {
  const stored = (event: StorageEvent) => {
    if (event.key === storageKey(workspaceId)) read(readSaved(workspaceId));
  };
  const saved = () => read(readSaved(workspaceId));
  window.addEventListener("storage", stored);
  window.addEventListener(SAVED, saved);
  return () => {
    window.removeEventListener("storage", stored);
    window.removeEventListener(SAVED, saved);
  };
}
