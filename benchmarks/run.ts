// The probe calls this inside the real AOT host. No model, file access by
// guest code, live profile, or external network is involved.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { totalmem } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import type { PtcBindingFunction, PtcJsonValue, PtcRuntime } from "@deepseek-ai/dsh-ptc-runtime";

const check: typeof assert.ok = assert.ok;
const payload = "0123456789abcdef".repeat(4096);
const round = (ms: number) => Math.round(ms * 1000) / 1000;
const clock = () => performance.now();

function summary(values: number[]) {
  const ordered = values.toSorted((a, b) => a - b);
  const mid = Math.floor(ordered.length / 2);
  const median = ordered.length % 2 ? ordered[mid]! : (ordered[mid - 1]! + ordered[mid]!) / 2;
  return { samplesMs: values.map(round), medianMs: round(median), p95Ms: round(ordered[Math.ceil(ordered.length * 0.95) - 1]!) };
}

// Concurrent snapshots can observe each other, even as a defunct child.
const measurementPids = new Set<number>();
function captureCommand(file: string, args: string[], timeout: number) {
  return new Promise<{ stdout: string; pid: number }>((resolve, reject) => {
    const proc = execFile(file, args, { env: { PATH: "", LANG: "C" }, timeout, encoding: "utf8" },
      (error, stdout) => error ? reject(error) : resolve({ stdout, pid: proc.pid! }));
    if (proc.pid) measurementPids.add(proc.pid);
  });
}

// Sum RSS of the host process and every descendant in one /bin/ps snapshot.
// The transient /bin/ps child that took the snapshot is excluded.
async function readTreeRss() {
  const { stdout, pid: samplerPid } = await captureCommand("/bin/ps", ["-axo", "pid=,ppid=,rss=,time=,comm="], 3000);
  const rows = new Map<number, { pid: number; ppid: number; rss: number; cpuMs: number }>();
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 3) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const rss = Number(parts[2]);
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid) || !Number.isFinite(rss) || rss < 0) continue;
    if (pid === samplerPid || measurementPids.has(pid)) continue;
    const cpuMs = Math.round(1000 * (parts[3] ?? "").split(":").reduce((v, part) => v * 60 + Number(part), 0));
    rows.set(pid, { pid, ppid, rss, cpuMs });
  }
  assert(rows.has(process.pid), `/bin/ps output did not contain host pid ${process.pid}`);
  const children = new Map<number, number[]>();
  for (const row of rows.values()) {
    const list = children.get(row.ppid);
    if (list) list.push(row.pid);
    else children.set(row.ppid, [row.pid]);
  }
  const seen = new Set<number>();
  const queue: number[] = [process.pid];
  let total = 0;
  let host = 0;
  let descendants = 0;
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const row = rows.get(pid);
    if (row) {
      total += row.rss;
      if (pid === process.pid) host = row.rss;
      else descendants += row.rss;
    }
    for (const kid of children.get(pid) ?? []) queue.push(kid);
  }
  const workers = [...seen].filter(id => id !== process.pid).map(id => ({ pid: id, rssKiB: rows.get(id)!.rss }));
  const cpuMs = [...seen].reduce((sum, pid) => sum + rows.get(pid)!.cpuMs, 0);
  return { totalKiB: total, hostKiB: host, childrenKiB: descendants, processes: seen.size, workers, cpuMs };
}

async function pressure(count: number, perWorkerKiB: number) {
  const { stdout } = await captureCommand("/usr/bin/memory_pressure", ["-Q"], 3000);
  const freePercent = Number(/free percentage:\s*(\d+)%/i.exec(stdout)?.[1]);
  const estimatedKiB = Math.ceil(count * Math.max(65536, perWorkerKiB) * 1.5);
  const allowed = freePercent >= 20 && freePercent <= 100 && estimatedKiB * 1024 < totalmem() * freePercent / 400;
  return { freePercent, estimatedKiB, allowed };
}

// Distinct owners must all enter the same fake tool concurrently. The barrier
// releases immediately when all arrive and has a short bounded timeout as a
// failure guard; peakWaiting proves real overlap across workers.
class ArrivalGate {
  readonly expected: number;
  arrived = 0;
  peakWaiting = 0;
  timeouts = 0;
  private waiting = 0;
  private readonly seen = new Set<number>();
  private readonly arrivalPromise: Promise<void>;
  private resolveArrival: (() => void) | undefined;

  constructor(expected: number, private readonly timeoutMs: number) {
    this.expected = expected;
    this.arrivalPromise = new Promise<void>(resolve => { this.resolveArrival = resolve; });
  }

  async wait(owner: number, signal?: AbortSignal): Promise<PtcJsonValue> {
    check(Number.isSafeInteger(owner) && owner >= 0 && owner < this.expected,
      `ArrivalGate owner ${owner} outside [0, ${this.expected})`);
    check(!this.seen.has(owner), `ArrivalGate duplicate owner ${owner}`);
    this.seen.add(owner);
    this.arrived++;
    if (this.arrived >= this.expected) this.resolveArrival?.();
    this.waiting++;
    if (this.waiting > this.peakWaiting) this.peakWaiting = this.waiting;
    await new Promise<void>(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => { finish(); };
      timer = setTimeout(() => { this.timeouts++; finish(); }, this.timeoutMs);
      if (signal?.aborted) {
        finish();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      void this.arrivalPromise.then(finish);
    });
    this.waiting--;
    return { owner, arrived: this.arrived, token: `owner-${owner}-token` };
  }
}

async function evaluate(runtime: PtcRuntime, stateOwner: object, program: string, expected: PtcJsonValue,
  functions: Record<string, PtcBindingFunction> = {}) {
  const started = clock();
  const result = await runtime.run(runtime.resolve({ stateOwner, program, timeoutMs: 20000,
    bindings: [{ global: "tools", functions }] }));
  const elapsed = clock() - started;
  assert(!result.error, `${program.slice(0, 64)}: ${result.error?.message}`);
  assert.deepEqual(result.value, expected);
  return elapsed;
}

async function usingOwners<T>(runtime: PtcRuntime, count: number, run: (owners: object[]) => Promise<T>) {
  const before = runtime.workerStats();
  const owners = Array.from({ length: count }, () => ({}));
  try { return await run(owners); }
  finally {
    await Promise.all(owners.map(owner => runtime.release(owner)));
    assert.deepEqual(runtime.workerStats(), before);
  }
}

async function cluster(runtime: PtcRuntime, count: number, rounds: number, perWorkerKiB: number) {
  const data = [];
  for (let i = 0; i < rounds; i++) {
    const guard = await pressure(count, perWorkerKiB);
    if (!guard.allowed) return { count, stopped: guard, data };
    const gate = new ArrivalGate(count, 6000);
    const baseline = await readTreeRss();
    const roundData = await usingOwners(runtime, count, async owners => {
      const start = clock();
      const results = await Promise.allSettled(owners.map((owner, index) => evaluate(runtime, owner,
        `const answer = await tools.meet({}); [answer.owner, answer.arrived, answer.token]`,
        [index, count, `owner-${index}-token`], { meet: async (_, signal) => gate.wait(index, signal) })));
      const elapsed = round(clock() - start);
      for (const result of results) if (result.status === "rejected") throw result.reason;
      assert.equal(gate.timeouts, 0);
      assert.equal(gate.peakWaiting, count);
      assert.equal(runtime.workerStats().idle, count);
      const loaded = await readTreeRss();
      assert.equal(loaded.processes - baseline.processes, count, JSON.stringify({ baseline, loaded }));
      return { elapsed, baseline, loaded, cpuMs: loaded.cpuMs - baseline.cpuMs, overlap: gate.peakWaiting, guard };
    });
    data.push(roundData);
  }
  return { count, data, ...summary(data.map(s => s.elapsed)) };
}

export async function benchmark(runtime: PtcRuntime, engine: string, counts: number[], samples: number) {
  assert(Number.isSafeInteger(samples) && samples > 0 && samples <= 20);
  assert(counts.length && counts.every((n, i) => Number.isSafeInteger(n) && n > (counts[i - 1] ?? 0) && n <= 10));
  assert.equal(runtime.workerStats().total, 0);
  const initial = await readTreeRss();
  assert((await pressure(1, 65536)).allowed, "Insufficient memory for benchmark");
  const calls = { ping: 0, batch: 0, build: 0 };
  const tools = {
    ping: async () => { calls.ping++; return 42; },
    batch: async () => { calls.batch++; await delay(5); return { text: payload }; },
    build: async () => { calls.build++; return { text: payload }; },
  };
  const ping = (owner: object) => evaluate(runtime, owner, "await tools.ping({})", 42, tools);
  const cold: number[] = [];
  for (let i = 0; i < samples; i++) cold.push(await usingOwners(runtime, 1, owners => ping(owners[0]!)));
  const single = await usingOwners(runtime, 1, async owners => {
    const owner = owners[0]!;
    await ping(owner);
    const warm = [], batch = [];
    for (let i = 0; i < samples; i++) warm.push(await ping(owner));
    for (let i = 0; i < samples; i++) batch.push(await evaluate(runtime, owner,
      "(await Promise.all([0,1,2,3].map(() => tools.batch({})))).map(x => x.text.length)",
      [65536, 65536, 65536, 65536], tools));
    await evaluate(runtime, owner, "const saved = await tools.build({}); saved.text.length", 65536, tools);
    const loaded = await readTreeRss();
    await delay(1000);
    const idle = await readTreeRss();
    const wakeMs = round(await evaluate(runtime, owner, "saved.text.slice(-4)", "cdef"));
    return { cold: summary(cold), warm: summary(warm), batch: summary(batch), loaded, idle, wakeMs };
  });
  assert.deepEqual(calls, { ping: samples * 2 + 1, batch: samples * 4, build: 1 });
  const clusters = [];
  let peakKiB = single.loaded.totalKiB;
  let observations = 0;
  let pending: Promise<void> | undefined;
  let sampleFailure: unknown;
  const timer = setInterval(() => {
    if (pending) return;
    pending = readTreeRss().then(reading => { observations++; peakKiB = Math.max(peakKiB, reading.totalKiB); })
      .catch(error => { sampleFailure = error; })
      .finally(() => { pending = undefined; });
  }, 50);
  try {
    for (const count of counts) {
      const group = await cluster(runtime, count, 3, single.loaded.childrenKiB);
      clusters.push(group);
      if (group.stopped) break;
      for (const sample of group.data) peakKiB = Math.max(peakKiB, sample.loaded.totalKiB);
    }
  } finally { clearInterval(timer); await pending; }
  if (sampleFailure) throw sampleFailure;
  const final = await readTreeRss();
  assert.equal(runtime.workerStats().total, 0);
  return { engine, initial, single, calls, clusters, peakKiB, observations, final };
}

// A single idle window: one retained value per engine, no guest calls during the wait.
export async function idleWindow(runtimes: PtcRuntime[], idleMs: number) {
  assert([1000, 600000].includes(idleMs));
  assert((await pressure(runtimes.length, 65536)).allowed);
  const owners = runtimes.map(() => ({}));
  const samples = [];
  try {
    let previous = await readTreeRss();
    for (const [i, runtime] of runtimes.entries()) {
      await evaluate(runtime, owners[i]!, "const held = await tools.build({}); held.text.length", payload.length,
        { build: async () => ({ text: payload }) });
      const next = await readTreeRss();
      const added = next.workers.filter(w => !previous.workers.some(p => p.pid === w.pid));
      assert.equal(added.length, 1, "Expected one new retained process");
      samples.push({ engine: ["bun", "psychoscript", "jillclimb"][i], pid: added[0]!.pid });
      previous = next;
    }
    const start = clock();
    await delay(idleMs);
    const elapsedMs = round(clock() - start);
    const after = await readTreeRss();
    const wake = [];
    for (const [i, sample] of samples.entries()) {
      const loaded = previous.workers.find(w => w.pid === sample.pid);
      const idle = after.workers.find(w => w.pid === sample.pid);
      assert(loaded && idle, `Lost retained worker for ${sample.engine}`);
      const wakeMs = await evaluate(runtimes[i]!, owners[i]!, "held.text.slice(-4)", "cdef");
      wake.push({ engine: sample.engine, loadedKiB: loaded.rssKiB, idleKiB: idle.rssKiB, wakeMs: round(wakeMs) });
    }
    return { elapsedMs, beforeKiB: previous.totalKiB, afterKiB: after.totalKiB, wake };
  } finally {
    for (const [i, runtime] of runtimes.entries()) await runtime.release(owners[i]!);
  }
}
