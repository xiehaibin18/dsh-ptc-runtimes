import { isAbsolute, resolve } from "node:path";
import { PtcRuntimeError, type PtcRunRequest, type PtcRunSpec, type PtcRunResult } from "@deepseek-ai/dsh-ptc-runtime";
import { capture, invalid } from "./bindings.ts";
import { Process, type Command, type Turn, type Limits, type Stats } from "./process.ts";

export interface Options extends Partial<Limits> {
  timeoutMs?: number;
  maxTimeoutMs?: number;
  maxMessageBytes?: number;
  onStats?: (stats: Stats) => void;
  onStateLost?: (owner: object) => void;
}

interface Engine extends Command {
  instructions: string;
  prepare?: (program: string) => string;
}
interface Session {
  worker: Process;
  cwd: string;
  busy: boolean;
  initialized: boolean;
  finished: Promise<void>;
}

function positive(n: number, name: string) {
  if (!Number.isSafeInteger(n) || n < 1) invalid(`Expected positive integer for ${name}`);
  return n;
}

export class Runtime {
  readonly language = "typescript";
  readonly isolation = "process";
  readonly programFormat = "repl";
  readonly retainsState = true;
  readonly sandboxMode = undefined;
  readonly executionInstructions: string;
  readonly timeout: { defaultMs: number; maxMs: number };
  private readonly sessions = new Set<Session>();
  private readonly retained = new Map<object, Session>();
  private readonly closing = new Map<object, Promise<void>>();
  private readonly limits: Limits;
  private readonly messageBytes: number;
  private initializer?: string;
  private admitted = false;
  private removing = false;
  private disposed = false;

  constructor(private readonly engine: Engine, private readonly config: Options = {}) {
    if (!isAbsolute(engine.executable)) invalid("Absolute worker executable required");
    const maxMs = Math.min(2147483647, positive(config.maxTimeoutMs ?? 120000, "maxTimeoutMs"));
    this.timeout = { defaultMs: Math.min(maxMs, positive(config.timeoutMs ?? 30000, "timeoutMs")), maxMs };
    this.messageBytes = Math.min(64 << 20, positive(config.maxMessageBytes ?? 8 << 20, "maxMessageBytes"));
    const { fuel, refill, maxFuel, memoryBytes, trim } = config;
    if (trim !== undefined && typeof trim !== "boolean") invalid("Expected boolean trim");
    for (const [key, n] of Object.entries({ fuel, refill, maxFuel, memoryBytes })) if (n !== undefined) positive(n, key);
    this.limits = { fuel, refill, maxFuel, memoryBytes, trim, maxOutputBytes: positive(config.maxOutputBytes ?? 256 << 10, "maxOutputBytes") };
    this.executionInstructions = [
      "Use erasable TypeScript, top-level await, and inspect(value) for output. No top-level return, modules, process, Bun or filesystem.",
      "Only the current tool bindings are available. Pass lossless JSON and await calls; effects survive errors. Use fresh declaration names.",
      "State belongs to this owner only. Prior const bindings cannot be assigned. Closures see live mutations; declarations completed before a throw may persist. Timeout or cancellation loses state.",
      engine.instructions,
    ].join(" ");
  }

  resolve(request: PtcRunRequest): PtcRunSpec {
    if (this.disposed || this.removing) throw new PtcRuntimeError("Runtime unavailable", "PTC_RUNTIME_UNAVAILABLE");
    if (typeof request?.program !== "string") invalid("Expected a TypeScript program");
    if (request.sandboxPolicy !== undefined) invalid("OS sandbox policies are not supported by this runtime");
    const { cwd = process.cwd(), timeoutMs = this.timeout.defaultMs, stateOwner } = request;
    if (typeof cwd !== "string" || !isAbsolute(cwd) || cwd.includes(String.fromCharCode(0))) invalid("Expected an absolute cwd");
    if (stateOwner !== undefined && (!stateOwner || typeof stateOwner !== "object")) invalid("Expected an owner object");
    if (request.signal !== undefined && !(request.signal instanceof AbortSignal)) invalid("Expected an AbortSignal");
    const capped = timeoutMs === null ? null : Math.min(this.timeout.maxMs, positive(timeoutMs, "timeoutMs"));
    capture(request.bindings);
    return { ...request, cwd: resolve(cwd), timeoutMs: capped };
  }

  async run(input: PtcRunSpec): Promise<PtcRunResult> {
    const spec = this.resolve(input);
    if (input.cwd === undefined || input.timeoutMs !== spec.timeoutMs) invalid("Expected a resolved cwd and timeout");
    this.admitted = true;
    const { stateOwner: owner, cwd, timeoutMs, signal = new AbortController().signal } = spec;
    if (signal.aborted) return { output: [], error: { kind: "abort", message: "Program cancelled" } };
    if (owner) {
      const current = this.retained.get(owner);
      if (current?.busy) throw new PtcRuntimeError("Owner already running", "PTC_RUNTIME_CONFLICT");
      if (current && current.cwd !== cwd) void current.worker.stop();
      const closing = this.closing.get(owner);
      if (closing) {
        await closing;
        // No program has been dispatched. Recheck disposal and concurrent admission.
        return this.run(spec);
      }
    }
    let session = owner && this.retained.get(owner);
    const turn: Turn = {
      bindings: capture(spec.bindings), options: this.limits, remaining: this.limits.maxOutputBytes,
      deadline: timeoutMs === null ? null : performance.now() + timeoutMs, timeoutMs, signal, output: { output: [] },
    };
    if (!session) {
      try { session = this.open(owner, cwd); }
      catch (error) { return { output: [], error: { kind: "worker-exit", message: String(error) } }; }
    }
    const finished = Promise.withResolvers<void>();
    session.finished = finished.promise;
    session.busy = true;
    const { worker } = session;
    const evaluate = async (source: string, discard: boolean, initializing = false) => {
      if (Buffer.byteLength(source) > this.messageBytes) {
        turn.output.error = { kind: "protocol", message: "Program exceeds message budget" };
        return;
      }
      let code: string;
      try { code = this.engine.prepare?.(source) ?? source; }
      catch (error) { turn.output.error = { kind: "exception", message: String(error) }; return; }
      await worker.execute(turn, code, discard, initializing);
    };
    try {
      if (!session.initialized && this.initializer !== undefined) await evaluate(this.initializer, true, true);
      if (!turn.output.error && !worker.dead) {
        session.initialized = true;
        await evaluate(spec.program, !!spec.discardCompletion);
      }
      if (worker.dead && !turn.output.error) turn.output.error = { kind: "protocol", message: "Worker closed between frames" };
    } catch (error) {
      turn.output.error = { kind: "protocol", message: String(error) };
    } finally {
      const failure = turn.output.error?.kind;
      if (!owner || !session.initialized || worker.dead || (failure && !["exception", "invalid-output", "output-limit"].includes(failure))) {
        await worker.stop();
      }
      session.busy = false;
      finished.resolve();
    }
    if (turn.stats) this.config.onStats?.(turn.stats);
    return turn.output;
  }

  private open(owner: object | undefined, cwd: string): Session {
    const worker = new Process(this.engine, this.messageBytes, () => {
      const closing = this.close(session).then(() => {
        this.sessions.delete(session);
        if (owner) this.closing.delete(owner);
      });
      if (owner && this.retained.get(owner) === session) {
        this.retained.delete(owner);
        this.closing.set(owner, closing);
        if (session.initialized) this.config.onStateLost?.(owner);
      }
    });
    const session: Session = { worker, cwd, initialized: false, busy: false, finished: Promise.resolve() };
    this.sessions.add(session);
    if (owner) this.retained.set(owner, session);
    return session;
  }

  registerEnvironmentInitializer(program: string) {
    if (this.admitted || this.disposed || this.removing || this.initializer !== undefined) invalid("Initializer must be registered once before admission");
    if (typeof program !== "string") invalid("Expected initializer source");
    this.initializer = program;
    let removal: Promise<void> | undefined;
    return () => {
      if (removal) return removal;
      this.removing = true;
      return removal = this.drain().then(() => {
        this.initializer = undefined;
        this.removing = false;
      }, error => { removal = undefined; throw error; });
    };
  }

  workerStats() {
    const total = this.retained.size;
    const busy = [...this.retained.values()].filter(s => s.busy).length;
    return { total, busy, idle: total - busy };
  }

  private async close(session: Session) {
    await Promise.all([session.worker.stop(), session.finished]);
  }

  async release(owner: object) {
    const session = this.retained.get(owner);
    if (session) await this.close(session);
    else await this.closing.get(owner);
  }

  async evictIdleWorkers() {
    const idle = [...this.retained.values()].filter(s => !s.busy);
    await Promise.all(idle.map(session => this.close(session)));
    return idle.length;
  }

  private async drain() {
    await Promise.all([...this.sessions].map(session => this.close(session)));
  }

  dispose() {
    this.disposed = true;
    return this.drain();
  }
}
