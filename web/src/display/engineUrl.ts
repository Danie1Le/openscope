/** Which engine the page starts with, from its own address. */
import { DEFAULT_ENGINE_URL } from "../scpi/socket";

/** Hosts on this machine, as `URL.hostname` writes them. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The engine named by `?engine=` in the page's query string `search`, or the default. The page
 * connects at once only to an engine on this machine: a link naming any other host would
 * otherwise show that host's replies as the instrument's readings without a click. Any other
 * value fills in the Engine field and waits for Connect.
 */
export function startingEngine(search: string): { url: string; connectNow: boolean } {
  const url = new URLSearchParams(search).get("engine");
  if (url === null) return { url: DEFAULT_ENGINE_URL, connectNow: true };
  return { url, connectNow: isLoopbackEngine(url) };
}

function isLoopbackEngine(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  return (url.protocol === "ws:" || url.protocol === "wss:") && LOOPBACK_HOSTS.has(url.hostname);
}
