import { describe, expect, it } from "vitest";
import { DEFAULT_ENGINE_URL } from "../scpi/socket";
import { startingEngine } from "./engineUrl";

describe("startingEngine", () => {
  it("connects to the default engine when the address names none", () => {
    expect(startingEngine("")).toEqual({ url: DEFAULT_ENGINE_URL, connectNow: true });
    expect(startingEngine("?other=1")).toEqual({ url: DEFAULT_ENGINE_URL, connectNow: true });
  });

  it.each([
    "ws://127.0.0.1:41234",
    "ws://localhost:5026",
    "wss://localhost",
    "ws://[::1]:5026",
    "WS://LOCALHOST:5026",
  ])("connects at once to %s on this machine", (url) => {
    expect(startingEngine(`?engine=${encodeURIComponent(url)}`)).toEqual({
      url,
      connectNow: true,
    });
  });

  it.each([
    "ws://attacker.example:8080",
    "ws://192.168.1.20:5026",
    "ws://127.0.0.1.attacker.example:5026",
    "ws://localhost.attacker.example",
    "ws://user@attacker.example",
    "http://127.0.0.1:5026",
    "javascript:alert(1)",
    "not a url",
    "",
  ])("fills in %j but waits for Connect", (url) => {
    expect(startingEngine(`?engine=${encodeURIComponent(url)}`)).toEqual({
      url,
      connectNow: false,
    });
  });
});
