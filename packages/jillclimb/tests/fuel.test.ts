import { expect, test } from "bun:test";
import { createRuntime } from "../src/index.ts";
import type { Stats } from "../../shared/src/process.ts";

test("jillclimb refills the same computation and exhausts fuel without replay", async () => {
  const stats: Stats[] = [];
  const runtime = createRuntime({ fuel: 20000, refill: 25000, maxFuel: 300000, onStats: s => stats.push(s) });
  const stateOwner = {};
  let calls = 0;
  const bindings = [{ global: "tools", functions: { count: async () => ++calls } }];
  const run = (program: string) => runtime.run(runtime.resolve({ stateOwner, bindings, program, timeoutMs: 5000 }));
  try {
    const ok = await run("await tools.count({}); let x = 0; for (let i=0; i<1000; i++) x+=i; x");
    expect(ok.value).toBe(499500);
    expect(calls).toBe(1);
    expect(stats[0]?.fuel).toBeGreaterThan(20000);
    expect(stats[0]?.fuel).toBeLessThanOrEqual(300000);
    expect(stats[0]?.refills).toBeGreaterThan(0);
    const failure = await run("await tools.count({}); for (;;) {}");
    expect(failure.error?.kind).toBe("timeout");
    expect(failure.error?.message).toContain("fuel");
    expect(calls).toBe(2);
    expect(runtime.workerStats().total).toBe(0);
    expect((await run("typeof x")).value).toBe("undefined");
    expect(calls).toBe(2);
  } finally { await runtime.dispose(); }
});

test("jillclimb reports an exhausted live memory allowance before executing tools", async () => {
  const runtime = createRuntime({ memoryBytes: 1000 });
  let calls = 0;
  try {
    const result = await runtime.run(runtime.resolve({
      program: "await tools.charge({})", bindings: [{ global: "tools", functions: { charge: async () => ++calls } }],
    }));
    expect(result.error?.kind).toBe("timeout");
    expect(result.error?.message).toContain("memory");
    expect(calls).toBe(0);
  } finally { await runtime.dispose(); }
});

test("jillclimb charges initialization and the first program to one fuel ceiling", async () => {
  const loop = "for (let i = 0; i < 1000; i++) {}";
  const run = async (initialize: boolean) => {
    const runtime = createRuntime({ maxFuel: 115000 });
    if (initialize) runtime.registerEnvironmentInitializer(loop);
    try {
      return await runtime.run(runtime.resolve({ program: loop + ";42", bindings: [] }));
    } finally { await runtime.dispose(); }
  };
  expect((await run(false)).value).toBe(42);
  const combined = await run(true);
  expect(combined.error?.kind).toBe("timeout");
  expect(combined.error?.message).toContain("fuel");
});

test("retained aggregates get a fresh ceiling on each turn without replay", async () => {
  const stats: Stats[] = [];
  // Both turns fit separately, but their combined consumption exceeds this ceiling.
  const maxFuel = 275_000;
  const runtime = createRuntime({ fuel: 25_000, refill: 25_000, maxFuel, onStats: s => stats.push(s) });
  const stateOwner = {};
  let calls = 0;
  const bindings = [{ global: "tools", functions: { shard: async () => ++calls } }];
  const aggregate = "{ const n = await tools.shard({}); for (let i = 0; i < 1000; i++) sum += n; } sum";
  const run = (program: string) => runtime.run(runtime.resolve({ stateOwner, program, bindings }));
  try {
    expect((await run("let sum = 0; " + aggregate)).value).toBe(1000);
    expect((await run(aggregate)).value).toBe(3000);
    expect(calls).toBe(2);
    expect(stats).toHaveLength(2);
    expect(stats.every(s => s.refills! > 0 && s.fuel! <= maxFuel)).toBe(true);
    expect(stats[0]!.fuel! + stats[1]!.fuel!).toBeGreaterThan(maxFuel);
    await runtime.release(stateOwner);
    expect(runtime.workerStats().total).toBe(0);
  } finally { await runtime.dispose(); }
});

test("the wall clock still interrupts a high-fuel turn after a side effect", async () => {
  const runtime = createRuntime({ fuel: 100_000, refill: 100_000, maxFuel: 100_000_000 });
  const stateOwner = {};
  let calls = 0;
  const bindings = [{ global: "tools", functions: { once: async () => ++calls } }];
  try {
    const start = await runtime.run(runtime.resolve({ stateOwner, program: "const marker = 7", bindings }));
    expect(start.error).toBeUndefined();
    const result = await runtime.run(runtime.resolve({ stateOwner, bindings, timeoutMs: 250,
      program: "await tools.once({}); for (;;) {}" }));
    expect(result.error?.kind).toBe("timeout");
    expect(result.error?.message).toMatch(/wall-clock/i);
    expect(runtime.workerStats().total).toBe(0);
    expect((await runtime.run(runtime.resolve({ stateOwner, program: "typeof marker", bindings }))).value).toBe("undefined");
    expect(calls).toBe(1);
  } finally { await runtime.dispose(); }
});
