// Loaded from the temporary BSH profile, never installed into the live host.
import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type {} from "@deepseek-ai/dsh-host-webserver";
import { executeToolBatch, NativeToolRegistry, ToolExecutionPipeline, ToolStep } from "@deepseek-ai/dsh-tools/pipeline";
import { pathToFileURL } from "node:url";
import { PtcToolRegistry } from "@deepseek-ai/dsh-tool-registry-ptc";
import { PtcImage, PtcInspectableValue, PtcRuntime, PtcRuntimeError } from "@deepseek-ai/dsh-ptc-runtime";

export const inject = ["webServer", "ptcRuntime", "tools", "systemPrompt"];

let executions = 0;
const sample = defineTool({
  name: "lookup", description: "Look up a fixture",
  parameters: { id: { type: "number", required: true } },
  output: { schema: { type: "number" }, render: (_, n) => [{ type: "text", text: String(n) }] },
  execute: async ({ id }) => { executions++; return id * 2; },
});

// No model, user files, or credentials are involved in the fixture. The fake tool
// uses no execution context; the agent supplies an identity for SDK scoping only.
const agent = {} as Parameters<typeof ToolStep.capture>[1];
const exec = {} as Parameters<typeof sample.execute>[1];
const attachment = { attachmentId: "sha256:aot", mediaType: "image/png", width: 1, height: 1, bytes: 1 } as ConstructorParameters<typeof PtcImage>[1];

async function throughPipeline(ctx: Context, source: NativeToolRegistry | PtcToolRegistry, name: string, args: object) {
  type Batch = Parameters<typeof executeToolBatch>[0];
  const id = crypto.randomUUID() as Batch["calls"][number]["id"];
  const batch = await executeToolBatch({
    calls: [{ type: "tool-call", name, arguments: JSON.stringify(args), id }],
    signal: AbortSignal.timeout(20000),
  }, new ToolExecutionPipeline(ctx, source));
  const result = batch.results[0]!.result;
  assert(!result.isError, result.isError ? result.error.message : "batch failed");
  return result.value;
}

async function exercise(ctx: Context, runtime: PtcRuntime, native: boolean) {
  const registry = new PtcToolRegistry(ctx, { name: "run_code", runtime });
  const revoke = registry.register(sample);
  const sdk = () => registry.renderSdk(ToolStep.capture(registry, agent));
  assert.match(sdk(), /lookup/);
  const call = (code: string) => throughPipeline(ctx, registry, "run_code", { description: "Verify fixture", code, timeoutMs: 12000 });
  const result = await call("inspect(await tools.lookup({ id: 21 }));");
  assert.match(JSON.stringify(result), /42/);
  const beforeDenial = executions;
  const removePolicy = ctx.on("tools/pre-execute", (exec, next) => exec.name === "lookup"
    ? Promise.resolve({ kind: "deny" as const, reason: "fixture denied" }) : next());
  try {
    const denied = await call("try { await tools.lookup({ id: 21 }) } catch (e) { if (e instanceof ToolCallError) inspect(e.toolName, e.message) }");
    assert.match(JSON.stringify(denied), /lookup.*fixture denied/);
    assert.equal(executions, beforeDenial);
  } finally { removePolicy(); }
  revoke();
  assert.doesNotMatch(sdk(), /lookup/);
  assert.match(JSON.stringify(await call("inspect(typeof tools.lookup);")), /undefined/);
  const functions = {
    lookup: async (args: unknown) => Number(await sample.execute(args as { id: number }, exec)),
    denied: async () => { throw new Error("denied"); },
    image: async () => new PtcImage("/fixture.png", attachment),
    view: async () => new PtcInspectableValue({ n: 42 }, "AOT_PROJECTION"),
  };
  const bindings = [{ global: "tools", functions, errorClass: { name: "ToolCallError", memberNameProperty: "toolName" } }];
  const program = [
    "const n: number = await tools.lookup({ id: 21 });",
    "let denial = false;",
    "try { await tools.denied({}) } catch (e) { denial = e instanceof ToolCallError && e.toolName === 'denied' }",
    "inspect(await tools.image({})); inspect(await tools.view({}));",
    native ? "[n, denial, process.pid, process.execPath]" : "[n, denial, typeof process, typeof Bun]",
  ].join("\n");
  const owner = {};
  const run = await runtime.run(runtime.resolve({ program, bindings, stateOwner: owner, timeoutMs: 20000 }));
  assert.equal(run.error, undefined, run.error?.message);
  assert(Array.isArray(run.value));
  assert.equal(run.value[0], 42);
  assert.equal(run.value[1], true);
  if (native) {
    assert.notEqual(run.value[2], process.pid);
    assert.equal(run.value[3], process.execPath);
  } else {
    assert.deepEqual(run.value.slice(2), ["undefined", "undefined"]);
    assert.equal(runtime.workerStats().idle, 1);
    let losses = 0;
    const stop = ctx.on("ptc-runtime/state-lost", loss => {
      if (loss.owner === owner && loss.runtime instanceof PtcRuntime) losses++;
    });
    try {
      assert.equal(await runtime.evictIdleWorkers(), 1);
      await runtime.release(owner);
      assert.equal(losses, 1);
    } finally { stop(); }
  }
  await runtime.release(owner);
  assert.throws(() => runtime.resolve({ program, bindings, cwd: "relative" }), PtcRuntimeError);
  assert(runtime instanceof PtcRuntime);
  assert(run.output.some(o => o.type === "image" && o.attachment.attachmentId === attachment.attachmentId));
  assert(run.output.some(o => o.type === "text" && o.text.includes("AOT_PROJECTION")));
  return run.value[0];
}

async function check(ctx: Context) {
  assert(ctx instanceof Context);
  const direct = new NativeToolRegistry();
  const remove = direct.register(sample);
  const answer = await throughPipeline(ctx, direct, "lookup", { id: 21 });
  assert.equal(answer, 42);
  remove();
  assert.equal(direct.get("lookup"), undefined);

  const runtime = ctx.ptcRuntime;
  const native = await exercise(ctx, runtime, true);
  const sentinel = {};
  const before = await runtime.run(runtime.resolve({ stateOwner: sentinel, bindings: [], program: "const sentinel = 42" }));
  assert.equal(before.error, undefined);
  const providers: Record<string, number> = {};
  if (process.env.PTC_BASELINE_ONLY !== "1") {
    for (const name of ["psychoscript", "jillclimb"]) {
      const path = `${process.env.PTC_ROOT}/packages/${name}/src/index.ts`;
      const { default: Provider } = await import(pathToFileURL(path).href);
      const isolated = ctx.isolate("ptcRuntime");
      const fiber = isolated.plugin(Provider, {});
      try {
        await fiber;
        const consumer = isolated.plugin({
          name: `check-${name}`, inject: ["ptcRuntime", "tools", "systemPrompt"],
          async apply(scope: Context) {
            assert.notEqual(scope.ptcRuntime, runtime);
            providers[name] = await exercise(scope, scope.ptcRuntime, false);
          },
        });
        try { await consumer; assert.equal(providers[name], 42); }
        finally { await consumer.dispose(); }
      } finally { await fiber.dispose(); }
    }
  }
  // Service reads return Cordis proxies. Prove continuity with a real retained binding.
  const after = await ctx.ptcRuntime.run(ctx.ptcRuntime.resolve({ stateOwner: sentinel, bindings: [], program: "sentinel" }));
  assert.equal(after.value, 42);
  await ctx.ptcRuntime.release(sentinel);
  return { direct: answer, native, providers, sdk: true, policyDenial: true, revocation: true,
    toolError: true, image: true, projection: true, identity: true, stateLossChecks: Object.keys(providers).length };
}

export function apply(ctx: Context) {
  ctx.effect(() => ctx.webServer.register({
    kind: "exact", auth: "required", path: "/ptc-probe",
    handler: async (_req, res) => {
      try { res.end(JSON.stringify({ ...await check(ctx), ok: true })); }
      catch (error) { res.statusCode = 500; res.end(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); }
    },
  }));
}
