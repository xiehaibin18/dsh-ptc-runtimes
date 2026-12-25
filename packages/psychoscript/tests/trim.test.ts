import { expect, test } from "bun:test";
import { createRuntime } from "../src/index.ts";
import type { Stats } from "../../shared/src/process.ts";

test("Psychoscript rejects unsupported resource controls instead of ignoring them", () => {
  for (const key of ["fuel", "refill", "maxFuel", "memoryBytes"]) {
    expect(() => createRuntime({ [key]: 1000 })).toThrow(key);
  }
});

test("Psychoscript unloads aliases and a captured value, then restores their identity", async () => {
  const stats: Stats[] = [];
  const runtime = createRuntime({ trim: true, onStats: s => stats.push(s) });
  const stateOwner = {};
  const run = (program: string) => runtime.run(runtime.resolve({ stateOwner, bindings: [], program }));
  try {
    const first = await run("const original = { n: 1 }; const alias = original; const read = () => original; original.n");
    expect(first.value).toBe(1);
    expect(stats[0]?.unloaded).toBeGreaterThanOrEqual(3);
    expect((await run("alias.n = 7; [alias === original, alias === read(), read().n]")).value).toEqual([true, true, 7]);
    expect(stats[1]?.reloads).toBeGreaterThan(0);
    expect(await runtime.evictIdleWorkers()).toBe(1);
    expect((await run("typeof original")).value).toBe("undefined");
  } finally { await runtime.dispose(); }
});
