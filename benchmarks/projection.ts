import assert from "node:assert/strict";
import { PtcInspectableValue, type PtcBindingFunction } from "@deepseek-ai/dsh-ptc-runtime";
import { jcConfig } from "../packages/bundle/src/config.ts";
import { createRuntime } from "../packages/jillclimb/src/index.ts";
import type { Stats } from "../packages/shared/src/process.ts";
import { aggregate, expectedAggregate, pagedFiles, pagedRead, previewCheck } from "./paged-fixtures.ts";

// These fixtures always reach the line cap before the byte cap. Assert that rather than
// emulating arbitrary filesystem windows. The installed smoke test uses the real BSH reader.
function windows(trailingNewline: boolean) {
  const pages = new Map<string, PtcInspectableValue>();
  for (const file of pagedFiles(trailingNewline)) {
    const path = `/stage-c/workspace/${file.path}`;
    const content = file.text.trimEnd().split("\n");
    const totalLines = content.length;
    assert.equal(totalLines, trailingNewline ? 2205 : 2206);
    for (const offset of [1, 2001]) {
      const part = content.slice(offset - 1, offset + 1999);
      assert(Buffer.byteLength(part.join("\n")) <= 50 * 1024 && part.every(l => l.length <= 2000));
      const lines = part.map((text, i) => ({ number: offset + i, text }));
      const footer = offset === 1 ? `(Showing lines 1-2000 of ${totalLines}. Use offset=2001 to continue.)`
        : `(End of file - total ${totalLines} lines)`;
      const text = [`<path>${path}</path>`, "<type>file</type>", "<content>",
        ...lines.map(l => `${l.number}: ${l.text}`), "", footer, "</content>"].join("\n");
      pages.set(`${file.path}:${offset}`, new PtcInspectableValue({ path, offset, lines, totalLines }, text));
    }
  }
  return pages;
}

const count = [
  "let count = 0;",
  "for (let i = 1; i <= 4; i++) {",
  "  const file_path = `logs/shard-${i}.json`;",
  "  for (const offset of [1, 2001]) count += (await tools.read({file_path, offset})).lines.length;",
  "}",
  "inspect(count);",
].join("\n");
const receive = 'const page = await tools.read({file_path:"logs/shard-1.json"});';
const programs = { count, parse: pagedRead, aggregate, preview: previewCheck,
  immediate: receive + "inspect(page);", retained: receive };

export async function measurePaged(scenario: keyof typeof programs, binary?: string, trailingNewline = false) {
  const pages = windows(trailingNewline);
  const seen: string[] = [];
  const read: PtcBindingFunction = async args => {
    const { file_path, offset = 1, limit = 2000 } = args as { file_path: string; offset?: number; limit?: number };
    const key = `${file_path}:${offset}`;
    seen.push(key);
    const page = pages.get(key);
    assert(page && limit >= (offset === 1 ? 2000 : 206), `Unexpected window: ${key}`);
    return page;
  };
  const bindings = [{ global: "tools", functions: { read }, errorClass: { name: "ToolCallError", memberNameProperty: "toolName" } }];
  const stateOwner = {};
  const defaults = jcConfig({});
  const counters: Stats[] = [];
  const runtime = createRuntime({ ...defaults, binary, onStats: s => counters.push(s) });
  const totalLines = trailingNewline ? 2205 : 2206;
  const turns: { stage: string; totalLines: number; reads: number; fuel: number; refills?: number; elapsedMs: number }[] = [];
  async function run(stage: string, program: string) {
    const before = seen.length;
    const start = performance.now();
    const result = await runtime.run(runtime.resolve({ stateOwner, program, bindings, discardCompletion: true }));
    const elapsedMs = Math.round(performance.now() - start);
    assert(!result.error, `${stage}: ${result.error?.message}`);
    assert(!result.outputTruncated);
    const stats = counters.shift();
    assert(stats?.fuel && stats.fuel <= 40_000_000, `${stage}: over 40M or missing fuel`);
    turns.push({ stage, totalLines, reads: seen.length - before, fuel: stats.fuel, refills: stats.refills, elapsedMs });
    return result.output.map(o => { assert(o.type === "text"); return o.text; });
  }
  try {
    const output = await run(scenario, programs[scenario]);
    const first = pages.get("logs/shard-1.json:1")!;
    if (scenario === "immediate" || scenario === "retained") {
      if (scenario === "immediate") assert.deepEqual(output, [first.text + "\n"]);
      else {
        assert.deepEqual(output, []);
        for (const stage of ["first-inspect", "repeat-inspect"]) {
          assert.deepEqual(await run(stage, "inspect(page);"), [first.text + "\n"]);
        }
        const changed = await run("modified-inspect", "page.lines[1234].text = 'changed'; inspect(page);");
        assert.equal(changed.length, 1);
        const expected = structuredClone(first.value) as { lines: { text: string }[] };
        expected.lines[1234]!.text = "changed";
        assert.deepEqual(JSON.parse(changed[0]!), expected);
      }
      assert.deepEqual(seen, ["logs/shard-1.json:1"]);
    } else if (scenario === "preview") {
      assert.deepEqual(seen.sort(), [...pages.keys()].filter(k => k.endsWith(":1")).sort());
      assert.equal(output.length, 9);
      assert.equal(output[8], `missing=${4 * (totalLines - 2000)}\n`);
    } else {
      assert.deepEqual(seen, [...pages.keys()]);
      if (scenario === "count") assert.deepEqual(output, [`${4 * totalLines}\n`]);
      else {
        const expected = [1, 2, 3, 4].map(i => `shard-${i} contiguous: true lineCount: ${totalLines} total: ${totalLines}\n`);
        if (scenario === "aggregate") expected.push(expectedAggregate + "\n");
        assert.deepEqual(output, expected);
      }
    }
    return turns;
  } finally { await runtime.dispose(); }
}
