// Loaded only in an isolated profile by scripts/bundle-smoke.ts.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Context } from "@deepseek-ai/cordis";
import type { AgentHandle } from "@deepseek-ai/dsh-agent";
import type {} from "@deepseek-ai/dsh-plugin-manager";
import type {} from "@deepseek-ai/dsh-tool-registry-ptc";
import type {} from "@deepseek-ai/dsh-sandbox-policy";
import type {} from "@deepseek-ai/dsh-user-approval";
import type {} from "@deepseek-ai/dsh-agent-preset-registry";
import type {} from "@deepseek-ai/dsh-host-webserver";
import type { PtcRuntime } from "@deepseek-ai/dsh-ptc-runtime";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { ToolStep } from "@deepseek-ai/dsh-tools/pipeline";

export const inject = ["webServer", "pluginManager", "agents", "agentPresets", "tools", "systemPrompt", "ptcRuntime"];
const name = "dsh-ptc-runtimes";
const engines = ["psychoscript", "jillclimb"];

async function mount(ctx: Context, engine: string) {
  const handle = await ctx.agents.create({
    meta: { cwd: process.cwd(), origin: "side" },
    async setup(scope, agent) {
      agent.session.append("approval/policy", { policy: "never", source: "delegation" });
      agent.session.append("sandbox/mode", { mode: "read-only", source: "delegation" });
      await ctx.agentPresets.mount(scope, `ptc-${engine}`);
      assert(scope.tools.getRegistration("read", agent));
      assert(scope.tools.getRegistration("bash", agent));
      scope.tools.restrict({ allow: ["read"] });
    },
  });
  return handle;
}

async function call(ctx: Context, { agent }: AgentHandle, code: string, expected = ["read"]) {
  const toolStep = ToolStep.capture(ctx.tools, agent);
  const sdk = ctx.bail("ptc/sdk-schemas", { toolStep });
  assert.equal(sdk?.registryName, "run_code");
  assert.deepEqual(sdk?.schemas.map(schema => schema.name), expected);
  assert.deepEqual(toolStep.declarations.map(tool => tool.name), ["run_code"]);
  const batch = await ctx.tools.execute({ agent, toolStep, signal: AbortSignal.timeout(15000),
    calls: [{ type: "tool-call", id: crypto.randomUUID() as Parameters<typeof ctx.tools.execute>[0]["calls"][number]["id"],
      name: "run_code", arguments: JSON.stringify({ code, description: "Check mounted preset" }) }],
  });
  const result = batch.results[0]!.result;
  assert(!result.isError, result.isError ? result.error.message : "run_code failed");
  return JSON.stringify(result.value);
}

// Use the installed registry and real read tool, not the metering harness bindings.
async function verifyFuelPreset(ctx: Context, handle: AgentHandle) {
  const entry = ToolStep.capture(ctx.tools, handle.agent).declarations[0]!;
  assert.match(entry.description, /Split work across run_code calls/);
  assert.match(entry.description, /last returned line number with totalLines/);
  assert.match(entry.description, /Continue from that number \+ 1 until EOF/);
  const fixtures: typeof import("../../benchmarks/fuel-fixtures.ts") = await import(
    pathToFileURL(join(process.env.PTC_ROOT!, "benchmarks/fuel-fixtures.ts")).href);
  const checked: string[] = [];
  for (const fixture of [fixtures.sources(24, 36), fixtures.shards(200, "pretty"), fixtures.sources(6, 12)]) {
    for (const file of fixture.files) await writeFile(join(process.env.HOME!, file.path), file.text);
    const answer = await call(ctx, handle, fixtures.programFor(fixture));
    assert.match(answer, new RegExp(`answer=${fixture.expected}\\b`), fixture.name);
    checked.push(fixture.name);
  }
  const paged: typeof import("../../benchmarks/paged-fixtures.ts") = await import(
    pathToFileURL(join(process.env.PTC_ROOT!, "benchmarks/paged-fixtures.ts")).href);
  await mkdir(join(process.env.HOME!, "logs"), { recursive: true });
  for (const file of paged.pagedFiles()) await writeFile(join(process.env.HOME!, file.path), file.text);
  const full = await call(ctx, handle, paged.aggregate);
  for (let i = 1; i <= 4; i++) assert(full.includes(`shard-${i} contiguous: true lineCount: 2206 total: 2206`));
  assert(full.includes(paged.expectedAggregate));
  const preview = await call(ctx, handle, paged.previewCheck);
  assert.match(preview, /missing=824\b/);
  checked.push("paged-aggregate", "partial-preview");
  assert.match(await call(ctx, handle, "inspect(100 + marker)"), /102/);
  return checked;
}

async function exercise(ctx: Context, phase: string) {
  const handles: AgentHandle[] = [];
  const runtimes: PtcRuntime[] = [];
  try {
    for (const engine of engines) {
      const handle = await mount(ctx, engine);
      handles.push(handle);
      const runtime = ctx.agentPresets.serviceFor(handle.agent, "ptcRuntime");
      assert(runtime && runtime.executionInstructions.toLowerCase().includes(engine));
      assert.equal(runtime.workerStats().total, 0);
      runtimes.push(runtime);
    }
    if (phase === "bench" || phase === "idle") {
      const { benchmark, idleWindow } = await import(pathToFileURL(join(process.env.PTC_ROOT!, "benchmarks/run.ts")).href);
      if (phase === "idle") return idleWindow([ctx.ptcRuntime, ...runtimes], Number(process.env.PTC_IDLE_MS));
      const runtimesById = new Map([["bun", ctx.ptcRuntime], ...engines.map((name, i) => [name, runtimes[i]!] as const)] as const);
      const engine = process.env.PTC_BENCH_ENGINE!;
      return { measurement: await benchmark(runtimesById.get(engine)!, engine, [1, 5, 10], 9) };
    }
    const native = ctx.ptcRuntime;
    const owner = {};
    try {
      const baseline = await native.run(native.resolve({ bindings: [], stateOwner: owner, program: "const marker=42" }));
      assert(!baseline.error, baseline.error?.message);
      for (const [i, handle] of handles.entries()) {
        const output = await call(ctx, handle, `const marker=${i + 1}; inspect([typeof tools.read, typeof tools.bash,
          typeof tools.write, typeof tools.cua, typeof tools.cua_run_code, typeof process].join(","))`);
        assert.match(output, /function,undefined,undefined,undefined,undefined,undefined/);
        assert.equal(runtimes[i]!.workerStats().idle, 1);
      }
      for (const [i, handle] of handles.entries()) {
        assert.match(await call(ctx, handle, "inspect(100 + marker)"), new RegExp(String(101 + i)));
        const read = await call(ctx, handle, 'inspect((await tools.read({ file_path: "input.txt" })).lines[0].text)');
        assert.match(read, /temp-workspace-42/);
        const local = (name: string) => handle.agent.ctx.tools.register(defineTool({
          name, description: "Local test tool", parameters: {},
          output: { schema: { type: "number" }, render: () => [] },
          execute: async () => 42,
        }));
        const removeShadow = local("write");
        const removeResult = local("structured_output");
        try {
          const recorded = await call(ctx, handle,
            `inspect([typeof tools.write, await tools.structured_output({})].join(","))`, ["read", "structured_output"]);
          assert.match(recorded, /undefined,42/);
        } finally { removeResult(); removeShadow(); }
        assert.match(await call(ctx, handle, "inspect(typeof tools.structured_output)"), /undefined/);
        const lift = handle.agent.ctx.tools.restrict({ allow: [] });
        try {
          const empty = await call(ctx, handle, "inspect(typeof tools === 'undefined' || typeof tools.read === 'undefined')", []);
          assert.match(empty, /true/);
        } finally { lift(); }
      }
      const fuelChecks = await verifyFuelPreset(ctx, handles[1]!);
      const rootLookup = handles.map(({ agent }) => agent.ctx.get("ptcRuntime")?.executionInstructions === native.executionInstructions);
      // Merely mounting a preset does not replace services on the outer Agent context.
      assert.deepEqual(rootLookup, [true, true]);
      await handles[0]!.agent.ctx.get("ptcRuntime")!.release(handles[0]!.agent);
      assert.equal(runtimes[0]!.workerStats().idle, 1);
      await runtimes[0]!.release(handles[0]!.agent);
      assert.equal(runtimes[0]!.workerStats().total, 0);
      assert.equal(runtimes[1]!.workerStats().idle, 1);
      const after = await native.run(native.resolve({ bindings: [], stateOwner: owner, program: "marker" }));
      assert.equal(after.value, 42);
      return { isolated: true, allowList: true, exactSdk: true, structuredOutput: true, fuelChecks, rootLookup, native: after.value };
    } finally { await native.release(owner); }
  } finally {
    for (const handle of handles) await handle.dispose();
    for (const runtime of runtimes) assert.equal(runtime.workerStats().total, 0);
  }
}

async function check(ctx: Context) {
  const phase = process.env.PTC_PHASE!;
  const pm = ctx.pluginManager;
  const roster = await ctx.agentPresets.list();
  const present = ["verify", "bench", "idle", "broken", "remove"].includes(phase);
  const [installed] = await pm.listBundles({ names: [name] });
  assert.equal(!!installed?.installed, present || phase === "disabled", JSON.stringify(installed?.error));
  assert.equal(!!installed?.enabled, present);
  if (installed?.installed) {
    assert.equal(installed.version, process.env.PTC_EXPECT_VERSION);
    assert(installed.meta?.icon?.startsWith("data:image/"), JSON.stringify(installed.meta?.error));
    assert(installed.meta && !installed.meta.error && installed.meta.title && installed.meta.description);
    const detail = await pm.readBundleDetail(name, "zh-CN");
    assert(detail.status === "found" && detail.markdown.includes("ptc-jillclimb"));
  }
  assert(roster.some(preset => preset.id === "ptc" && !preset.broken));
  for (const engine of engines) {
    const preset = roster.find(row => row.id === `ptc-${engine}`);
    assert.equal(!!preset, present, JSON.stringify(installed?.error));
    if (phase === "broken" && engine === "psychoscript") {
      assert(preset?.broken, "Missing Bun must mark this preset broken");
      await assert.rejects(mount(ctx, engine));
    } else if (preset) assert(!preset.broken, JSON.stringify(preset));
  }
  const checks = ["verify", "bench", "idle"].includes(phase) ? await exercise(ctx, phase) : {};
  const change = phase === "install" ? await pm.installBundle(process.env.PTC_ARCHIVE!)
    : phase === "verify" ? await pm.setBundleEnabled(name, false)
    : phase === "disabled" ? await pm.setBundleEnabled(name, true)
    : phase === "remove" ? await pm.removeBundle(name) : undefined;
  if (change) assert(change.changed && ["applied", "restart-required"].includes(change.application), JSON.stringify(change));
  return { phase, present, version: installed?.version, application: change?.application, ...checks };
}

export function apply(ctx: Context) {
  const home = process.env.HOME!;
  assert(home.includes("dsh-ptc-aot-smoke-") && process.env.DSH_HOME === join(home, "dsh"));
  let invoked = false;
  ctx.effect(() => ctx.webServer.register({
    kind: "exact", auth: "required", path: "/ptc-probe",
    handler: async (_req, res) => {
      try {
        assert(!invoked);
        invoked = true;
        const heartbeat = process.env.PTC_PHASE === "idle" ? setInterval(() => res.write(" "), 5000) : undefined;
        try { res.end(JSON.stringify({ ...await check(ctx), ok: true })); }
        finally { clearInterval(heartbeat); }
      } catch (error) { res.statusCode = 500; res.end(error instanceof Error ? `${error}\n${error.stack}` : String(error)); }
    },
  }));
}
