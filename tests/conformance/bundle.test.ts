import { expect, test } from "bun:test";
import { budgets, executable, jcConfig, psConfig } from "../../packages/bundle/src/config.ts";

test("packaged providers validate budgets and do not expose launcher options", () => {
  const defaults = jcConfig({});
  expect(defaults.memoryBytes).toBe(64 << 20);
  expect(budgets(defaults, "jillclimb")).toMatchObject({
    fuel: 100_000, refill: 100_000, maxFuel: 100_000_000, timeoutMs: 30_000, maxTimeoutMs: 120_000,
  });
  expect(budgets(jcConfig({ maxFuel: 10_000_000 }), "jillclimb").maxFuel).toBe(10_000_000);
  expect(budgets(psConfig({ trim: true }), "psychoscript").trim).toBe(true);
  for (const config of [{ timeoutMs: 0 }, { timeoutMs: 6000, maxTimeoutMs: 5000 },
    { maxOutputBytes: 2048, maxMessageBytes: 1024 }, { maxMessageBytes: 1 << 27 },
    { trim: 1 }, { binary: "/bin/false" }, { onStats: false }, { fuel: 3 }]) {
    expect(() => budgets(config as Parameters<typeof budgets>[0], "psychoscript")).toThrow();
  }
  for (const bad of [0, NaN, -1, 1.5, Infinity]) expect(() => budgets({ refill: bad }, "jillclimb")).toThrow();
});

test("the installed jillclimb preset carries the same budgets as its schema", async () => {
  const file = Bun.file(new URL("../../packages/bundle/cordis.patch.yml", import.meta.url));
  type Row = { id: string; config: unknown };
  const patch = Bun.YAML.parse(await file.text()) as { insert: Row[] }[];
  const preset = patch.flatMap(p => p.insert).find(row => row.id === "preset-ptc-jillclimb")!;
  const group = (preset.config as { plugins: Row[] }).plugins.find(row => row.id === "ptc-engine")!;
  const provider = (group.config as Row[]).find(row => row.id === "runtime-jillclimb")!;
  expect(provider.config).toEqual(jcConfig({}));
});

test("a missing executable fails before mounting a packaged runtime", () => {
  for (const path of [null, "relative", "/nonexistent/ptc-jillclimb"]) expect(() => executable(path, "test")).toThrow();
});
