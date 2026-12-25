import { expect, test } from "bun:test";
import { PtcInspectableValue, type PtcJsonValue } from "@deepseek-ai/dsh-ptc-runtime";
import { measurePaged } from "../../../benchmarks/projection.ts";
import { createRuntime } from "../src/index.ts";

for (const scenario of ["aggregate", "preview"] as const) {
  test(`jillclimb T3 ${scenario} fits one turn and distinguishes partial reads`, async () => {
    const turns = await measurePaged(scenario);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.reads).toBe(scenario === "preview" ? 4 : 8);
  }, 35_000);
}

function projected(view: () => PtcInspectableValue) {
  const runtime = createRuntime();
  const stateOwner = {};
  const bindings = [{ global: "tools", functions: { view: async () => view() },
    errorClass: { name: "ToolCallError", memberNameProperty: "toolName" } }];
  const run = (program: string) => runtime.run(runtime.resolve({ stateOwner, program, bindings, discardCompletion: true }));
  return { run, dispose: () => runtime.dispose() };
}

const text = (line: string) => ({ type: "text" as const, text: line + "\n" });

test("projection baseline precedes aliases and ignores guest stringify and accessor hooks", async () => {
  const original = { lines: [{ n: 1, s: "猫🥟" }], toJSON: "data", ["__proto__"]: 3 };
  const { run, dispose } = projected(() => new PtcInspectableValue(original, "ORIGINAL"));
  try {
    const first = await run(`let hits = 0; JSON.stringify = () => { hits++; return "fake" };
      const view = await tools.view({}); const alias = view.lines[0]; alias.n = 2; inspect(view);`);
    expect(first.error).toBeUndefined();
    expect(first.output).toEqual([text(JSON.stringify({ ...original, lines: [{ n: 2, s: "猫🥟" }] }))]);
    const next = await run(`alias.n = 1; inspect(view);
      Object.defineProperty(alias, "n", { get() { hits++; return 1; } }); inspect(view); inspect(hits);`);
    expect(next.error).toBeUndefined();
    expect(next.output).toEqual([text("ORIGINAL"), text("[non-JSON object]"), text("0")]);
  } finally { await dispose(); }
});

test("inherited toJSON hooks never observe new projected objects or arrays", async () => {
  const { run, dispose } = projected(() => new PtcInspectableValue([{ nested: [1] }], "ARRAY"));
  try {
    const setup = await run(`let hits = 0; const hook = { configurable: true, get() { hits++; throw Error("hook"); } };
      Object.defineProperty(Object.prototype, "toJSON", hook);`);
    expect(setup.error).toBeUndefined();
    const result = await run(`inspect(await tools.view({})); delete Object.prototype.toJSON;
      Object.defineProperty(Array.prototype, "toJSON", hook); inspect(await tools.view({}));
      delete Array.prototype.toJSON;
      Object.setPrototypeOf(Array.prototype, Object.defineProperty({}, "toJSON", hook));
      inspect(await tools.view({})); inspect(hits);`);
    expect(result.error).toBeUndefined();
    expect(result.output).toEqual([text("ARRAY"), text("ARRAY"), text("ARRAY"), text("0")]);
  } finally { await dispose(); }
});

test("projection rejects a container at depth 96 at delivery, not at inspection", async () => {
  let depth = 95;
  let leaf: PtcJsonValue = {};
  const { run, dispose } = projected(() => {
    let value = leaf;
    for (let i = 0; i < depth; i++) value = [value];
    return new PtcInspectableValue(value as PtcJsonValue[], "DEEP");
  });
  const receive = `try { const deep = await tools.view({}); inspect("received"); inspect(deep); }
    catch (error) { inspect(error.name, error.toolName, error.message); }`;
  try {
    expect((await run(receive)).output).toEqual([text("received"), text("DEEP")]);
    depth = 96;
    for (leaf of [{}, []]) {
      const result = await run(receive);
      expect(result.error).toBeUndefined();
      expect(result.output).toEqual([text("ToolCallError view projection requires lossless JSON")]);
    }
    leaf = 42;
    expect((await run(receive)).output).toEqual([text("received"), text("DEEP")]);
    depth = 97;
    expect((await run(receive)).error?.kind).toBe("protocol");
  } finally { await dispose(); }
});

test("projected host results still require lossless JSON without invoking getters", async () => {
  let hits = 0;
  const invalid = [{ get x() { hits++; return 1; } }, [NaN], [-0], Array(1)];
  const { run, dispose } = projected(() => new PtcInspectableValue(invalid.shift()!, "INVALID"));
  try {
    const reply = await run(`for (let i = 0; i < 4; i++) {
      try { inspect(await tools.view({})); } catch (e) { inspect(e.name, e.toolName); }
    }`);
    expect(reply.error).toBeUndefined();
    expect(reply.output).toEqual(Array(4).fill(text("ToolCallError view")));
    expect(hits).toBe(0);
  } finally { await dispose(); }
});
