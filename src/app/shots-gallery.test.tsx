// @vitest-environment jsdom
// The Shots page over a long history: every shot can be reached from it.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const SHOTS = Array.from({ length: 81 }, (_, i) => ({
  id: `s${i}`,
  medium: "video",
  options: null,
  modelKey: "kling",
  modelLabel: "Kling",
  prompt: `Shot number ${i}.`,
  aspectRatio: "9:16",
  durationS: 5,
  resolution: "720p",
  status: "failed",
  progress: null,
  errorDetail: "It failed.",
  favorite: false,
  relaunched: true,
  createdAt: new Date(2026, 0, 1),
  videoUrl: null,
  downloadUrl: null,
}));

vi.mock("~/app/_components/workspace-context", () => ({
  useWorkspace: () => ({ status: "ready", workspaceId: "ws1" }),
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/shots", useRouter: () => ({ push: vi.fn() }) }));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({ shots: { list: { invalidate: vi.fn() } } }),
    actors: { list: { useQuery: () => ({ data: [] }) } },
    shots: {
      models: { useQuery: () => ({ isPending: true }) },
      mediaModels: { useQuery: () => ({ isPending: true }) },
      // As the router answers: the newest forty, unless more are asked for.
      list: {
        useQuery: (input: { favorites?: boolean; limit?: number }) => ({
          isPending: false,
          isPlaceholderData: false,
          data: input.favorites ? [] : SHOTS.slice(0, input.limit ?? 40),
        }),
      },
      launch: { useMutation: () => ({}) },
      launchPhoto: { useMutation: () => ({}) },
      launchVoice: { useMutation: () => ({}) },
      relaunch: { useMutation: () => ({}) },
      favorite: { useMutation: () => ({}) },
    },
  },
}));

import ShotsPage from "./(app)/shots/page";

afterEach(() => {
  cleanup();
  for (const key of ["troupe.shots.composer", "troupe.shots.media"]) localStorage.removeItem(key);
});

describe("the Shots page over a long history", () => {
  it("opens with the newest forty and adds the earlier ones on demand, down to the first", () => {
    render(<ShotsPage />);
    const shown = () => within(screen.getByRole("tabpanel")).getAllByRole("article").length;
    const earlier = () => screen.queryByRole("button", { name: "Show earlier shots" });
    expect(shown()).toBe(40);
    fireEvent.click(earlier()!);
    expect(shown()).toBe(80);
    fireEvent.click(earlier()!);
    expect(shown()).toBe(81);
    expect(screen.getByText("Shot number 80.")).toBeDefined();
    // Nothing earlier is left to offer.
    expect(earlier()).toBeNull();
  });
});
