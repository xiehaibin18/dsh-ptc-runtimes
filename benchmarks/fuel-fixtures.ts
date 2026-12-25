// Deterministic stand-ins for Stage C, shared by the meter and the installed AOT probe.
export interface Fixture {
  name: string;
  files: { path: string; text: string }[];
  operation: "regex" | "filter";
  expected: number;
}

export function sources(count: number, functions: number): Fixture {
  const files = Array.from({ length: count }, (_, i) => ({
    path: `route-${i}.ts`,
    text: Array.from({ length: functions }, (_, j) => [
      `// Route ${i}-${j}: example handler for a project event.`,
      `export function handle${i}_${j}(amount: number): number {`,
      `  return amount + ${j};`,
      "}",
    ].join("\n")).join("\n"),
  }));
  return { name: `ts-${count}x${functions}`, files, operation: "regex", expected: count * functions };
}

export function shards(size: 180 | 200, layout: "rows" | "pretty"): Fixture {
  let expected = 0;
  const files = Array.from({ length: 4 }, (_, i) => {
    const records = Array.from({ length: 200 }, (_, j) => {
      const id = i * 200 + j;
      const score = (id * 137) % 1000;
      if (id % 4 && id % 3 === 0 && score > 500) expected += id;
      return { id, kind: id % 3 === 0 ? "warn" : "info", active: id % 4 !== 0, score,
        owner: `team-${id % 11}`, payload: "x".repeat(size === 180 ? 108 : 132) };
    });
    const pretty = JSON.stringify(records, null, 2);
    // Change only the line breaks inside records, preserving the input byte count.
    const text = layout === "pretty" ? pretty : pretty.replace(/\n(?=    |  [}])/g, " ");
    return { path: `shard-${i}.json`, text };
  });
  return { name: `json-${size}-${layout}`, files, operation: "filter", expected };
}

const results = {
  read: "values.reduce((n, v) => n + v.lines.length, 0)",
  join: "texts.reduce((n, t) => n + t.length, 0)",
  parse: "texts.reduce((n, t) => n + JSON.parse(t).length, 0)",
  filter: "texts.flatMap(t => JSON.parse(t)).filter(r => r.active && r.kind === 'warn' && r.score > 500).reduce((n, r) => n + r.id, 0)",
  regex: "texts.reduce((n, t) => n + [...t.matchAll(/^export\\s+function\\s+(\\w+)\\(/gm)].length, 0)",
};

export type Stage = keyof typeof results;

export function programFor(fixture: Fixture, stage: Stage = fixture.operation) {
  const paths = JSON.stringify(fixture.files.map(f => f.path));
  // Block scope lets successive calls use the same retained worker without redeclarations.
  return ["{",
    `const values = await Promise.all(${paths}.map(file_path => tools.read({ file_path })));`,
    stage === "read" ? "" : "const texts = values.map(v => v.lines.map(l => l.text).join('\\n'));",
    `inspect('answer=' + (${results[stage]}));`,
    "}",
  ].join("\n");
}
