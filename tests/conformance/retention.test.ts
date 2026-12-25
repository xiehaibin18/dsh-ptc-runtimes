import { describe, expect, it } from "bun:test";
import { PtcImage, PtcInspectableValue, PtcRuntimeError, type PtcRunSpec } from "@deepseek-ai/dsh-ptc-runtime";
import { createRuntime as psychoscript } from "../../packages/psychoscript/src/index.ts";
import { createRuntime as jillclimb } from "../../packages/jillclimb/src/index.ts";

const ref = { attachmentId: "sha256:test", mediaType: "image/png", width: 1, height: 1, bytes: 1 } as ConstructorParameters<typeof PtcImage>[1];

for (const [name, create] of Object.entries({ psychoscript, jillclimb })) {
  describe(`${name} retained values and lifecycle`, () => {
    it("keeps image identity and stops projecting a modified value", async () => {
      const runtime = create({ trim: true });
      const stateOwner = {};
      const bindings = [{ global: "tools", functions: {
        image: async () => new PtcImage("/fixture.png", ref),
        view: async () => new PtcInspectableValue({ inside: { n: 1 } }, "PRESENTATION"),
      } }];
      const run = (program: string) => runtime.run(runtime.resolve({ stateOwner, bindings, program, discardCompletion: true }));
      try {
        const first = await run("const image = await tools.image({}); const view = await tools.view({}); inspect(view); inspect(image);");
        expect(first.error).toBeUndefined();
        expect(first.output).toEqual([{ type: "text", text: "PRESENTATION\n" }, { type: "image", attachment: ref }]);
        const later = await run("inspect(view); view.inside.n = 2; inspect(view); inspect(image); inspect({ __dsh_ptc_image: 'pretend' });");
        expect(later.error).toBeUndefined();
        expect(later.output.map(o => o.type)).toEqual(["text", "text", "image", "text"]);
        expect(later.output[0]).toEqual(first.output[0]);
        expect(later.output[2]).toEqual(first.output[1]);
        expect(JSON.stringify(later.output[1])).toContain("2");
        expect(JSON.stringify(later.output[3])).toContain("pretend");
      } finally { await runtime.dispose(); }
    });

    it("rejects lossy data before tool dispatch and completion, without reading getters", async () => {
      const runtime = create();
      const stateOwner = {};
      let calls = 0;
      const bindings = [{ global: "tools", functions: { touch: async () => ++calls } }];
      const run = (program: string) => runtime.run(runtime.resolve({ stateOwner, bindings, program }));
      try {
        for (const code of ["-0", "NaN", "[1,,2]", "({ get value() { tools.touch({}); return 1; } })"]) {
          expect((await run(code)).error?.kind).toBe("invalid-output");
          expect((await run(`await tools.touch(${code})`)).error?.kind).toBe("exception");
        }
        expect(calls).toBe(0);
      } finally { await runtime.dispose(); }
    });

    it("reports contract misuse, serializes owner release, and invalidates on cwd change", async () => {
      const lost: object[] = [];
      const runtime = create({ onStateLost: owner => lost.push(owner) });
      const stateOwner = {};
      const run = (program: string, cwd?: string) => runtime.run(runtime.resolve({ stateOwner, bindings: [], program, cwd }));
      try {
        await expect(runtime.run({ program: "1", bindings: [] } as unknown as PtcRunSpec)).rejects.toBeInstanceOf(PtcRuntimeError);
        const remove = runtime.registerEnvironmentInitializer("const initial = 9");
        expect((await run("const value = 1; initial")).value).toBe(9);
        expect((await run("typeof value", "/")).value).toBe("undefined");
        expect(lost).toHaveLength(1);
        expect(lost[0]).toBe(stateOwner);
        const first = runtime.release(stateOwner);
        const second = runtime.release(stateOwner);
        const next = run("initial");
        await Promise.all([first, second]);
        expect((await next).value).toBe(9);
        expect(lost).toHaveLength(2);
        await remove();
        await remove();
        expect((await run("typeof initial")).value).toBe("undefined");
      } finally { await runtime.dispose(); }
    });

    it("retains live closures but does not copy const bindings like scoped-repl", async () => {
      const runtime = create();
      const stateOwner = {};
      const run = (program: string) => runtime.run(runtime.resolve({ stateOwner, bindings: [], program }));
      try {
        expect((await run("const limit = 1; const readLimit = () => limit;")).error).toBeUndefined();
        expect((await run("limit = 2; [limit, readLimit()]")).error?.kind).toBe("exception");
        expect((await run("readLimit()")).value).toBe(1);
        expect((await run("let n = 2; const read = () => n;")).error).toBeUndefined();
        expect((await run("n = 7; [n, read()]")).value).toEqual([7, 7]);
        expect((await run("const beforeThrow = await Promise.resolve(1); throw Error('stop')")).error?.kind).toBe("exception");
        expect((await run("beforeThrow")).value).toBe(1);
        const redeclared = await run("const limit = 3; limit");
        if (name === "psychoscript") expect(redeclared.value).toBe(3);
        else expect(redeclared.error?.kind).toBe("exception");
      } finally { await runtime.dispose(); }
    });
  });
}
