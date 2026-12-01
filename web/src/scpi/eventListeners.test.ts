import { describe, expect, it } from "vitest";
import { EventListeners } from "./eventListeners";

describe("EventListeners", () => {
  it("calls the listeners of the event's type only, in the order they were added", () => {
    const listeners = new EventListeners();
    const calls: string[] = [];
    listeners.add("message", (event: { data: string }) => calls.push(`first ${event.data}`));
    listeners.add("close", () => calls.push("close"));
    listeners.add("message", (event: { data: string }) => calls.push(`second ${event.data}`));
    listeners.emit("message", { data: "x" });
    listeners.emit("open", {});
    expect(calls).toEqual(["first x", "second x"]);
  });
});
