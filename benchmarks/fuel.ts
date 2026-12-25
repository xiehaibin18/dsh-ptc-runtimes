// Meter the actual Release worker. No model, persistent profile, or external tool calls.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { PtcInspectableValue, type PtcBindingFunction } from "@deepseek-ai/dsh-ptc-runtime";
import { jcConfig } from "../packages/bundle/src/config.ts";
import { createRuntime } from "../packages/jillclimb/src/index.ts";
import type { Stats } from "../packages/shared/src/process.ts";
import { programFor, shards, sources, type Fixture, type Stage } from "./fuel-fixtures.ts";
import { measurePaged } from "./projection.ts";

const root = resolve(import.meta.dirname, "..");
const binary = resolve(root, "packages/jillclimb/rust/target/release/ptc-jillclimb");
assert(await Bun.file(binary).exists(), "Run bun run build:release first");
const defaults = jcConfig({});
const caps = [10_000_000, 50_000_000, defaults.maxFuel];

function makeRead(file: Fixture["files"][number]) {
  const lines = file.text.split("\n").map((text, i) => ({ number: i + 1, text }));
  assert(lines.length <= 2000 && lines.every(line => line.text.length <= 2000));
  assert(Buffer.byteLength(file.text) <= 50 * 1024, "Fixture exceeds the default BSH read window");
  const path = `/fixture/${file.path}`;
  const projection = [`<path>${path}</path>`, "<type>file</type>", "<content>",
    ...lines.map(line => `${line.number}: ${line.text}`), "", `(End of file - total ${lines.length} lines)`,
    "</content>"].join("\n");
  return new PtcInspectableValue({ path, offset: 1, lines, totalLines: lines.length }, projection);
}

async function measure(fixture: Fixture, stage: Stage, maxFuel: number) {
  const { files, operation, expected } = fixture;
  const replies = new Map(files.map(f => [f.path, makeRead(f)]));
  const bytes = files.reduce((n, f) => n + Buffer.byteLength(f.text), 0);
  const lines = files.reduce((n, f) => n + f.text.split("\n").length, 0);
  const answer = stage === "read" ? lines : stage === "join" ? bytes : stage === "parse" ? 800 : expected;
  const calls: string[] = [];
  const read: PtcBindingFunction = async args => {
    const path = (args as { file_path: string }).file_path;
    calls.push(path);
    const reply = replies.get(path);
    assert(reply, `Unexpected read: ${path}`);
    return reply;
  };
  let stats: Stats | undefined;
  const runtime = createRuntime({ ...defaults, binary, maxFuel, onStats: value => { stats = value; } });
  const stateOwner = {};
  try {
    const spec = runtime.resolve({ stateOwner, program: programFor(fixture, stage), discardCompletion: true,
      bindings: [{ global: "tools", functions: { read }, errorClass: { name: "ToolCallError", memberNameProperty: "toolName" } }],
    });
    const start = performance.now();
    const result = await runtime.run(spec);
    const elapsedMs = Math.round(performance.now() - start);
    assert.equal(new Set(calls).size, calls.length, "Tool calls must not replay");
    assert(stats && typeof stats.refills === "number", "Missing worker counters");
    if (result.error) {
      assert.equal(result.error.kind, "timeout");
      assert.match(result.error.message, /fuel budget exhausted/);
      assert(stage === operation && maxFuel < defaults.maxFuel, `${fixture.name} must fit the default preset`);
      assert.equal(runtime.workerStats().total, 0);
    } else {
      assert.deepEqual(result.output, [{ type: "text", text: `answer=${answer}\n` }]);
      assert.equal(calls.length, files.length);
      assert(stats.fuel && stats.fuel <= maxFuel);
    }
    return { workload: fixture.name, bytes, lines, stage, maxFuel, status: result.error ? "exhausted" : "pass",
      fuel: stats.fuel ?? null, refills: stats.refills, reads: calls.length, elapsedMs };
  } finally { await runtime.dispose(); }
}

const fixtures = [sources(6, 12), sources(24, 12), sources(24, 36)];
for (const size of [180, 200] as const) {
  const rows = shards(size, "rows");
  const pretty = shards(size, "pretty");
  rows.files.forEach((f, i) => {
    assert.equal(Buffer.byteLength(f.text), Buffer.byteLength(pretty.files[i]!.text));
    assert.deepEqual(JSON.parse(f.text), JSON.parse(pretty.files[i]!.text));
  });
  fixtures.push(rows, pretty);
}

const results = [];
for (const fixture of fixtures) {
  // Independent cumulative stages, not differences of counters across owners.
  const stages: Stage[] = ["read", "join"];
  if (fixture.operation === "filter") stages.push("parse");
  for (const stage of stages) results.push(await measure(fixture, stage, defaults.maxFuel));
  for (const cap of caps) results.push(await measure(fixture, fixture.operation, cap));
}
console.table(results.filter(r => r.stage === "filter" || r.stage === "regex"));
const projection = [];
for (const stage of ["count", "parse", "aggregate", "preview", "immediate", "retained"] as const) {
  projection.push(...await measurePaged(stage, binary));
}
for (const stage of ["aggregate", "preview"] as const) projection.push(...await measurePaged(stage, binary, true));
console.table(projection);
const output = resolve(root, "benchmarks/results/fuel-0.1.2.json");
await Bun.write(output, JSON.stringify({ bun: Bun.version, defaults, results, projection }, null, 2) + "\n");
console.log(output);
