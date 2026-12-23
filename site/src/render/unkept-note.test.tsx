// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { UnkeptNote } from "./unkept-note";

afterEach(cleanup);

describe("the note about videos this browser has not stored", () => {
  it("is absent while every video is stored", () => {
    render(<UnkeptNote renders={[]} retry={async () => {}} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says there is no room, that the render is done, and tries again when asked", async () => {
    const retry = vi.fn(async () => {});
    render(<UnkeptNote renders={[{ url: "/app/media/a1", full: true }]} retry={retry} />);
    const note = screen.getByRole("alert").textContent;
    expect(note).toMatch(/A finished video is not stored yet: this browser has no room left for it/);
    expect(note).toMatch(/no need to render again/);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledOnce();
    expect(await screen.findByRole("button", { name: "Try again" })).toBeDefined();
  });

  it("does not blame the space when something else failed", () => {
    render(<UnkeptNote renders={["a", "b"].map((id) => ({ url: `/m/${id}`, full: false }))} retry={async () => {}} />);
    expect(screen.getByRole("alert").textContent).toMatch(/2 finished videos .* could not write them/);
    expect(screen.getByRole("alert").textContent).not.toMatch(/room|space/);
  });
});
