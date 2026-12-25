// Stage C T3 programs against synthetic nine-field records, not the original user files.
import assert from "node:assert/strict";

export function pagedFiles(trailingNewline = false) {
  return Array.from({ length: 4 }, (_, index) => {
    const shard = index + 1;
    const logs = Array.from({ length: 200 }, (_, i) => {
      const id = index * 200 + i;
      return { id, time: `2026-12-25T00:00:${String(i % 60).padStart(2, "0")}Z`, level: id % 3 ? "info" : "warn",
        user: `u-${id % 71}`, region: "hk", active: id % 4 !== 0, score: id * 137 % 1000, count: id % 7, message: "" };
    });
    // A trailing newline counts in split("\n"), but is not an extra BSH content line.
    const body = trailingNewline ? { shard, logs } : { shard, version: 1, logs };
    const render = () => JSON.stringify(body, null, 2) + (trailingNewline ? "\n" : "");
    const padding = 52_015 - Buffer.byteLength(render());
    logs.forEach((row, i) => {
      row.message = "x".repeat(Math.floor(padding / logs.length) + Number(i < padding % logs.length));
    });
    const text = render();
    assert.equal(Buffer.byteLength(text), 52_015);
    assert.equal(text.split("\n").length, 2206);
    return { path: `logs/shard-${shard}.json`, text };
  });
}

// Keep the two reported scripts intact. Assertions below append only workload-specific checks.
export const pagedRead = [
  "const full: string[] = [];",
  "const totals: number[] = [];",
  "for (let i = 1; i <= 4; i++) {",
  "  const a = await tools.read({ file_path: `logs/shard-${i}.json`, offset: 1, limit: 2000 });",
  "  const b = await tools.read({ file_path: `logs/shard-${i}.json`, offset: 2001, limit: 500 });",
  "  totals.push(a.totalLines);",
  "  const lines = [...a.lines, ...b.lines];",
  "  const ok = lines.length === a.totalLines && lines.every((l, idx) => l.number === idx + 1);",
  "  inspect(`shard-${i}`, \"contiguous:\", ok, \"lineCount:\", lines.length, \"total:\", a.totalLines);",
  "  full.push(lines.map((l) => l.text).join(\"\\n\"));",
  "}",
  "const parsed = full.map((t) => JSON.parse(t));",
].join("\n");

export const preview = [
  "const paths = [1,2,3,4].map(i => `logs/shard-${i}.json`);",
  "const results = await Promise.all(paths.map(p => tools.read({ file_path: p }).catch(e => ({ error: String(e) }))));",
  "for (const r of results) {",
  "  if ('error' in (r as any)) { inspect(r); continue; }",
  "  const rr = r as any;",
  "  inspect(rr.path, rr.totalLines);",
  "  inspect(rr.lines.map((l:any)=>l.text).join('\\n').slice(0, 600));",
  "}",
].join("\n");

export const aggregate = [
  pagedRead,
  "const rows = parsed.flatMap(p => p.logs);",
  "const hits = rows.filter(r => r.level === 'warn' && r.active && r.score > 500);",
  "inspect('records=' + rows.length, 'hits=' + hits.length, 'sum=' + hits.reduce((s,r) => s + r.id, 0));",
].join("\n");

export const previewCheck = preview + "\ninspect('missing=' + results.reduce((n,r) => n + r.totalLines - r.lines.length, 0));";

// Compute the oracle independently from record IDs, not the guest program or its output.
const ids = Array.from({ length: 800 }, (_, id) => id).filter(id => id % 3 === 0 && id % 4 !== 0 && id * 137 % 1000 > 500);
export const expectedAggregate = `records=800 hits=${ids.length} sum=${ids.reduce((a,b) => a + b, 0)}`;
