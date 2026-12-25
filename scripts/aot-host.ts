// Launch only an existing AOT binary. All profile links and writes stay in a new temporary home.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
const bsh = resolve(process.env.BSH_ROOT ?? join(root, "../beepseek-harness"));
const binary = process.env.BSH_AOT ?? join(bsh, "apps/cli/lib/dsh-web-aot");

async function check(url: URL, interrupt: AbortController) {
  assert.equal(url.hostname, "127.0.0.1");
  const route = new URL("/ptc-probe", url);
  const get = (target: URL, cookie?: string) => fetch(target, {
    redirect: "manual", headers: cookie ? { cookie } : {},
    signal: AbortSignal.any([interrupt.signal, AbortSignal.timeout(720000)]),
  });
  assert.equal((await get(route)).status, 401, "Anonymous request must be rejected");
  const login = await get(url);
  assert.equal(login.status, 303, "Session exchange");
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  assert(cookie && new URL(login.headers.get("location")!, url).origin === url.origin);
  const reply = await get(route, cookie);
  const text = await reply.text();
  assert.equal(reply.status, 200, text.slice(0, 2500));
  const result = JSON.parse(text);
  assert.equal(result.ok, true);
  return result;
}

type Visit = (phase: string, extra?: Record<string, string>) => Promise<Record<string, unknown>>;

export async function isolatedHost(fixture: string, work: (visit: Visit) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), "dsh-ptc-aot-smoke-"));
  const profile = join(home, "dsh");
  const plugin = join(profile, "profiles/aot-probe");
  const probe = join(plugin, "index.ts");
  const patch = join(home, "probe.patch.json");
  const interrupt = new AbortController();
  const abort = () => interrupt.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    execFileSync(process.execPath, ["--tsconfig-override=/dev/null", join(bsh, "apps/swift-shell/script/link_bun_profile.mjs"), bsh, profile],
      { cwd: home, timeout: 30000 });
    await mkdir(plugin);
    await writeFile(join(home, "input.txt"), "temp-workspace-42");
    await copyFile(join(root, fixture), probe);
    await writeFile(patch, JSON.stringify([{ insert: [{ id: "ptc-aot-probe", name: probe }] }]));
    const visit: Visit = async (phase, extra) => {
      interrupt.signal.throwIfAborted();
      const host = spawn(binary, ["web", "--patch", patch, "--host", "127.0.0.1", "--port", "0", "--no-open"], {
        cwd: home, stdio: ["ignore", "pipe", "pipe"],
        env: {
          HOME: home, TMPDIR: home, DSH_HOME: profile, DSH_AGENTS_HOME: join(home, "agents"),
          DSH_AOT_TRACE: "1", PATH: phase === "source" ? "" : [dirname(Bun.which("pnpm")!), dirname(Bun.which("node")!), "/usr/bin", "/bin"].join(":"), DSH_TELEMETRY_DISABLED: "1", DSH_PERMISSION_MODE: "read-only",
          PTC_ROOT: root, BSH_ROOT: bsh, PTC_BUN: process.execPath,
          PTC_BASELINE_ONLY: process.env.PTC_BASELINE_ONLY ?? "0",
          PTC_PHASE: phase, pnpm_config_offline: "true", npm_config_offline: "true", CI: "true", ...extra,
        },
      });
      const ready = Promise.withResolvers<URL>();
      const closed = Promise.withResolvers<number | null>();
      host.on("error", ready.reject);
      host.on("close", code => { closed.resolve(code); ready.reject(Error(`Host exited: ${code}`)); });
      let trace = "";
      const stdout = createInterface({ input: host.stdout });
      stdout.on("line", line => {
        if (line.startsWith("dsh web: http://127.0.0.1:")) ready.resolve(new URL(line.slice(9)));
        else trace = (trace + line + "\n").slice(-64000);
      });
      host.stderr.on("data", chunk => { trace = (trace + String(chunk)).slice(-64000); });
      const timeout = setTimeout(() => ready.reject(Error("Host not ready")), 20000);
      interrupt.signal.addEventListener("abort", () => ready.reject(Error("Interrupted")), { once: true });
      try {
        const result = await check(await ready.promise, interrupt);
        assert(trace.includes("[aot-plugin:disk] " + pathToFileURL(probe).href), "Disk plugin trace");
        return result;
      } catch (error) {
        const safe = trace.replace(/token=[^& ]+/g, "token=REDACTED");
        throw Error(`${error}\n${safe.slice(-1200)}`);
      } finally {
        clearTimeout(timeout);
        host.kill("SIGTERM");
        const force = setTimeout(() => host.kill("SIGKILL"), 5000);
        const code = await closed.promise;
        clearTimeout(force);
        if (code !== 0) throw Error(`Temporary host exit ${code}`);
      }
    }
    await work(visit);
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
    if (dirname(home) === resolve(tmpdir()) && home.startsWith(join(tmpdir(), "dsh-ptc-aot-smoke-"))) {
      await rm(home, { recursive: true, force: true });
    }
  }
}
