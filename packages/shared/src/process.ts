import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { PtcRunFailure, PtcRunResult } from "@deepseek-ai/dsh-ptc-runtime";
import { capture, encode, type Images } from "./bindings.ts";
import { MessageLimit, snapshot } from "./json.ts";

export interface Stats { fuel?: number; refills?: number; unloaded?: number; reloads?: number }
export interface Limits {
  fuel?: number; refill?: number; maxFuel?: number; memoryBytes?: number; trim?: boolean;
  maxOutputBytes: number;
}
export interface Command { executable: string; args: string[]; cwd: string }
export interface Turn {
  bindings: ReturnType<typeof capture>;
  options: Limits;
  output: PtcRunResult;
  remaining: number;
  timeoutMs: number | null;
  deadline: number | null;
  signal: AbortSignal;
  stats?: Stats;
}

const FAILURES = new Set(["exception", "timeout", "invalid-output", "output-limit", "protocol", "worker-exit", "abort", "sandbox-unavailable"]);
const decoder = new TextDecoder("utf8", { fatal: true });
const MAX_CALLS = 4096;
const MAX_IN_FLIGHT = 64;

function output(turn: Turn, images: Images, frame: Record<string, unknown>) {
  const { text, image } = frame;
  if (typeof image === "string" && text === undefined) {
    const attachment = images.get(image);
    if (!attachment) throw Error("Unknown image handle");
    if (turn.remaining >= 1) {
      turn.output.output.push({ type: "image", attachment });
      turn.remaining--;
    } else turn.output.outputTruncated = true;
    return;
  }
  if (typeof text !== "string" || image !== undefined) throw Error("Invalid output frame");
  const bytes = Buffer.from(text);
  let end = Math.min(bytes.length, turn.remaining);
  if (end < bytes.length) {
    while (end && (bytes[end] & 192) === 128) end--;
    turn.output.outputTruncated = true;
  }
  if (end) turn.output.output.push({ type: "text", text: bytes.toString("utf8", 0, end) });
  turn.remaining = turn.output.outputTruncated ? 0 : turn.remaining - end;
}

export class Process {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly images: Images = new Map();
  private readonly closed = Promise.withResolvers<void>();
  private sequence = 0;
  private accept?: (frame: Record<string, unknown>) => void;
  private finish?: (error?: PtcRunFailure) => void;
  private chunks: Buffer[] = [];
  private size = 0;
  private diagnostic = "";
  dead = false;

  constructor(command: Command, private readonly limit: number, private readonly lost: () => void) {
    this.child = spawn(command.executable, command.args, { cwd: command.cwd, env: { PATH: "", LANG: "C" }, stdio: "pipe" });
    const fail = (error: Error) => this.stop("worker-exit", error.message);
    this.child.on("error", fail);
    this.child.stdin.on("error", fail);
    this.child.stdout.on("error", fail);
    this.child.stderr.on("error", fail);
    this.child.stderr.on("data", chunk => { this.diagnostic = (this.diagnostic + String(chunk)).slice(-512); });
    this.child.stdout.on("data", (chunk: Buffer) => this.read(chunk));
    this.child.once("close", (code, signal) => {
      this.closed.resolve();
      if (this.size) this.stop("protocol", "Unterminated frame");
      else this.stop("worker-exit", `Worker exited (${signal ?? code}) ${this.diagnostic}`);
    });
  }

  stop(kind: PtcRunFailure["kind"] = "abort", message = "Worker released") {
    if (!this.dead) {
      this.dead = true;
      this.finish?.({ kind, message });
      this.images.clear();
      if (this.child.pid && this.child.exitCode === null) this.child.kill("SIGKILL");
      this.lost();
    }
    return this.closed.promise;
  }

  private read(chunk: Buffer) {
    try {
      while (chunk.length && !this.dead) {
        const cut = chunk.indexOf(10);
        const part = cut < 0 ? chunk : chunk.subarray(0, cut);
        this.size += part.length;
        if (this.size > this.limit) throw Error("Incoming frame exceeds budget");
        this.chunks.push(part);
        if (cut < 0) return;
        const line = Buffer.concat(this.chunks, this.size);
        this.size = 0;
        this.chunks = [];
        if (!this.accept) throw Error("Unexpected frame between programs");
        this.accept(JSON.parse(decoder.decode(line)));
        chunk = chunk.subarray(cut + 1);
      }
    } catch (error) { this.stop("protocol", String(error).slice(0, 300)); }
  }

  private send(frame: unknown) {
    const line = JSON.stringify(frame) + "\n";
    if (Buffer.byteLength(line) > this.limit || this.child.stdin.writableLength > this.limit) {
      this.stop("protocol", "Outgoing frame exceeds budget");
      return;
    }
    this.child.stdin.write(line);
  }

  execute(turn: Turn, code: string, discard: boolean, initializing: boolean): Promise<void> {
    const run = ++this.sequence;
    const controller = new AbortController();
    const settled = Promise.withResolvers<void>();
    const seen = new Set<number>();
    let pending = 0;
    const { options, bindings, signal } = turn;
    const abort = () => this.stop("abort", "Program cancelled");
    const expire = () => this.stop("timeout", `Wall-clock budget expired (${turn.timeoutMs} ms)`);
    const remaining = () => turn.deadline === null ? null : Math.ceil(turn.deadline - performance.now());
    const expired = () => (remaining() ?? 1) <= 0;
    const timeoutMs = remaining();
    const timer = timeoutMs === null ? undefined : setTimeout(expire, Math.max(1, timeoutMs));
    this.finish = error => {
      this.finish = this.accept = undefined;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (error) turn.output.error = error;
      controller.abort();
      settled.resolve();
    };
    const dispatch = async (id: number, global: string, name: string, args: unknown) => {
      const envelope = { type: "reply", run, id };
      const active = () => !controller.signal.aborted && !this.dead && run === this.sequence;
      try {
        const fn = bindings.get(global)?.functions.get(name);
        if (!fn) throw Error(`Binding unavailable: ${global}.${name}`);
        const value = await fn(args, controller.signal);
        if (active()) this.send({ ...envelope, ok: true, ...encode(value, this.images, this.limit) });
      } catch (reason) {
        if (active() && reason instanceof MessageLimit) return void this.stop("protocol", "Binding reply exceeds message budget");
        if (active()) this.send({ ...envelope, ok: false, message: reason instanceof Error ? reason.message : String(reason) });
      } finally { pending--; }
    };
    this.accept = frame => {
      if (expired()) return void expire();
      if (frame.run !== run) throw Error("Mismatched run");
      if (frame.type === "output") return output(turn, this.images, frame);
      if (frame.type === "call") {
        const { id, global, name, args } = frame;
        if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0 || seen.has(id) ||
            typeof global !== "string" || typeof name !== "string" || !Object.hasOwn(frame, "args") ||
            seen.size >= MAX_CALLS || pending >= MAX_IN_FLIGHT) throw Error("Invalid or over-budget call");
        snapshot(args, this.limit);
        seen.add(id);
        pending++;
        void dispatch(id, global, name, args).catch(() => this.stop("protocol", "Failed to encode reply"));
        return;
      }
      if (frame.type !== "done") throw Error("Unknown packet");
      if (frame.stats !== undefined) {
        if (!frame.stats || typeof frame.stats !== "object" || Array.isArray(frame.stats) ||
            Object.values(frame.stats).some(n => !Number.isSafeInteger(n) || n < 0)) throw Error("Invalid statistics");
        turn.stats = frame.stats;
      }
      if (frame.error !== undefined) {
        const failure = frame.error as PtcRunFailure;
        if (!failure || !FAILURES.has(failure.kind) || typeof failure.message !== "string" || "value" in frame) throw Error("Invalid failure");
        this.finish!({ kind: failure.kind, message: failure.message });
      } else if (!discard && "value" in frame) {
        try {
          const value = snapshot(frame.value, this.limit);
          if (Buffer.byteLength(JSON.stringify(value)) > options.maxOutputBytes) {
            this.finish!({ kind: "output-limit", message: "Completion exceeds output budget" });
          } else {
            turn.output.value = value;
            this.finish!();
          }
        } catch { this.finish!({ kind: "invalid-output", message: "Expected lossless JSON" }); }
      } else this.finish!();
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else if (expired()) expire();
    else this.send({
      type: "run", run, code, discard, initializing, timeoutMs, options,
      bindings: Array.from(bindings, ([global, ns]) => ({ global, functions: [...ns.functions.keys()], errorClass: ns.errorClass })),
    });
    return settled.promise;
  }
}
