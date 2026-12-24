// @vitest-environment jsdom
// The assistant's page: what it confirmed is never offered again as if it
// had not run, whatever happened to the answer.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface MutationOptions {
  onSuccess: (result: unknown, sent: unknown) => void;
  onError: (error: { message: string; data?: unknown }, sent: unknown) => void;
}
let sendOptions: MutationOptions;
let decideOptions: MutationOptions;
const send = vi.fn();
const decide = vi.fn();

vi.mock("next/navigation", () => ({ usePathname: () => "/assistant", useRouter: () => ({ push: vi.fn() }) }));
vi.mock("~/app/_components/workspace-context", () => ({
  useWorkspace: () => ({ status: "ready", workspaceId: "ws1" }),
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({ invalidate: async () => {} }),
    assistant: {
      status: { useQuery: () => ({ isPending: false, data: { ready: true, model: "m", problem: null } }) },
      send: {
        useMutation: (options: MutationOptions) => {
          sendOptions = options;
          return { mutate: send, isPending: false };
        },
      },
      decide: {
        useMutation: (options: MutationOptions) => {
          decideOptions = options;
          return { mutate: decide, isPending: false };
        },
      },
    },
  },
}));

import AssistantPage from "./(app)/assistant/page";

// jsdom has no Element.scrollTo; the log scrolls to its newest turn.
Element.prototype.scrollTo = () => {};

const KEY = "troupe-assistant:ws1";
const asked = [
  { role: "user", content: "Draw a cup" },
  {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "c1", type: "function", function: { name: "launch_photo", arguments: "{}" } }],
  },
];
const pending = { toolCallId: "c1", tool: "launch_photo", summary: "Draw the photo on FLUX.", estimatedCostUsd: 0.01 };
const drawn = {
  role: "tool",
  tool_call_id: "c1",
  content: JSON.stringify({ ok: true, summary: "completed" }),
};
const saved = () => JSON.parse(localStorage.getItem(KEY)!) as { messages: unknown[]; pending: unknown };

beforeEach(() => localStorage.setItem(KEY, JSON.stringify({ messages: asked, pending })));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.removeItem(KEY);
});

describe("the assistant's page", () => {
  it("sends back what was shown with Confirm, and says when it is no longer that", () => {
    const quoted = { ...pending, tool: "launch_render", summary: "Render v1.", basis: '{"scriptId":"s1"}' };
    localStorage.setItem(KEY, JSON.stringify({ messages: asked, pending: quoted }));
    render(<AssistantPage />);
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(decide).toHaveBeenCalledWith(
      expect.objectContaining({
        approve: true,
        approved: { summary: "Render v1.", estimatedCostUsd: 0.01, basis: '{"scriptId":"s1"}' },
      }),
    );
    const now = { ...quoted, summary: "Render v2.", basis: '{"scriptId":"s2"}', changed: true };
    act(() => decideOptions.onSuccess({ messages: asked, pending: now, error: null }, { approve: true }));
    expect(screen.getByText("Render v2.")).toBeDefined();
    expect(screen.getByText(/not what you were shown before/)).toBeDefined();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeDefined();
  });

  it("asks only for the answer again when the model failed after a confirmed action", () => {
    render(<AssistantPage />);
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "c1", approve: true, messages: asked }));
    act(() =>
      decideOptions.onSuccess(
        { messages: [...asked, drawn], pending: null, error: "OpenRouter could not be reached." },
        { approve: true },
      ),
    );
    expect(screen.getByRole("alert").textContent).toBe("OpenRouter could not be reached.");
    expect(screen.queryByRole("group", { name: "Confirm" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Ask again for an answer" }));
    expect(send).toHaveBeenCalledWith({ workspaceId: "ws1", messages: [...asked, drawn] });
    expect(decide).toHaveBeenCalledOnce();
  });

  it("says that a confirmed action may have run when its answer was lost, also after a reload", () => {
    const first = render(<AssistantPage />);
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    act(() => decideOptions.onError({ message: "Failed to fetch" }, { approve: true }));
    expect(screen.getByRole("button", { name: "Confirm again" })).toBeDefined();
    first.unmount();
    render(<AssistantPage />);
    expect(screen.getByRole("button", { name: "Confirm again" })).toBeDefined();
    expect(screen.getByText(/it may have run/)).toBeDefined();
  });

  it("offers a plain Confirm again when the studio refused before running anything", () => {
    render(<AssistantPage />);
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    act(() =>
      decideOptions.onError(
        { message: "The assistant needs an OpenRouter key.", data: { code: "PRECONDITION_FAILED" } },
        { approve: true },
      ),
    );
    expect(screen.getByRole("button", { name: "Confirm" })).toBeDefined();
    expect(screen.queryByText(/it may have run/)).toBeNull();
  });

  it("keeps an answer that comes after the page was left, and shows it on the page opened since", () => {
    const first = render(<AssistantPage />);
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    const { onSuccess } = decideOptions;
    first.unmount();
    render(<AssistantPage />);
    const answer = { role: "assistant", content: "Here is the cup." };
    act(() => onSuccess({ messages: [...asked, drawn, answer], pending: null, error: null }, { approve: true }));
    expect(screen.getByText("Here is the cup.")).toBeDefined();
    expect(screen.queryByRole("group", { name: "Confirm" })).toBeNull();
    expect(saved()).toEqual({ messages: [...asked, drawn, answer], pending: null });
  });

  it("does not put a late answer in place of a conversation started since", () => {
    const first = render(<AssistantPage />);
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    const { onSuccess } = decideOptions;
    first.unmount();
    render(<AssistantPage />);
    fireEvent.click(screen.getByRole("button", { name: "New" }));
    const late = { messages: [...asked, drawn], pending: null, error: "Late." };
    act(() => onSuccess(late, { approve: true }));
    expect(saved()).toEqual({ messages: [], pending: null });
    fireEvent.change(screen.getByLabelText("Ask the assistant"), { target: { value: "List my projects" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    act(() => onSuccess(late, { approve: true }));
    expect(saved().messages).toEqual([{ role: "user", content: "List my projects" }]);
    expect(screen.getByText("List my projects")).toBeDefined();
  });

  it("shows the answer when this browser keeps no conversation", () => {
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    render(<AssistantPage />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    act(() => decideOptions.onSuccess({ messages: asked, pending: null, error: null }, { approve: false }));
    fireEvent.click(screen.getByRole("button", { name: "New" }));
    fireEvent.change(screen.getByLabelText("Ask the assistant"), { target: { value: "Hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const messages = [
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi there." },
    ];
    act(() => sendOptions.onSuccess({ messages, pending: null, error: null }, {}));
    expect(screen.getByText("Hi there.")).toBeDefined();
    full.mockRestore();
  });

  it("offers to ask again when the answer to a message never came", () => {
    localStorage.setItem(KEY, JSON.stringify({ messages: asked.slice(0, 1), pending: null }));
    render(<AssistantPage />);
    fireEvent.click(screen.getByRole("button", { name: "Ask again for an answer" }));
    expect(send).toHaveBeenCalledWith({ workspaceId: "ws1", messages: asked.slice(0, 1) });
    act(() => sendOptions.onError({ message: "Down", data: { code: "BAD_GATEWAY" } }, {}));
    expect(screen.getByRole("alert").textContent).toBe("Down");
  });
});
