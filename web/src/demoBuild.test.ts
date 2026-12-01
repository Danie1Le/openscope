/**
 * The two builds (#103, ADR 0005): the normal page must hold none of the Simulated engine, and the
 * demo page (`VITE_DEMO=1`) must run it.
 */
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { afterEach, describe, expect, it, vi } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

afterEach(() => {
  vi.unstubAllEnvs();
});

/** The source modules, relative to web/, of which some code is in the built page. */
async function builtModules(): Promise<string[]> {
  const built = await build({ root: ROOT, logLevel: "warn", build: { write: false } });
  return [built]
    .flat()
    .flatMap((result) => ("output" in result ? result.output : []))
    .flatMap((output) => (output.type === "chunk" ? Object.entries(output.modules) : []))
    .filter(([, module]) => module.renderedLength > 0)
    .map(([id]) => id.replaceAll("\\", "/").replace(/^.*?\/web\/src\//, "src/"));
}

describe("the built page", () => {
  it("holds no demo module in the normal build", async () => {
    vi.stubEnv("VITE_DEMO", undefined); // Unset, as `npm run build` leaves it.
    const modules = await builtModules();
    expect(modules).toContain("src/App.tsx");
    expect(modules.filter((id) => id.startsWith("src/demo/"))).toEqual([]);
  });

  it("holds the Simulated engine in the demo build", async () => {
    vi.stubEnv("VITE_DEMO", "1");
    const modules = await builtModules();
    expect(modules).toContain("src/demo/demoMode.ts");
    expect(modules).toContain("src/demo/engine.ts");
  });
}, 60_000);
