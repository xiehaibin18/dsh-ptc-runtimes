/**
 * Persistent Psychoscript worker process for the PTC runtime.
 *
 * The host owns authority, deadlines, output bounds, and wire validation. This process owns one
 * Psychoscript session (persistent bindings, erasable TypeScript, lazy trim/restore) and mirrors
 * host bindings as dispatch stubs so saved references always consult the current run's authority.
 */

import { inspect as nodeInspect } from "node:util";
import { Host, Runtime, parseProgram } from "psychoscript";
import { snapshot as copyJson } from "../../shared/src/json.ts";

const BRIDGE_GLOBAL = "__dsh_ptc_host";
const HELPER_NAMES = [
  "Image",
  "inspect",
  "__dsh_ptc_images",
  "__dsh_ptc_classes",
  "__dsh_ptc_active_errors",
  "__dsh_ptc_projections",
  "__dsh_ptc_clone",
  "__dsh_ptc_same",
  "__dsh_ptc_beginRun",
  "__dsh_ptc_errorClass",
  "__dsh_ptc_registerError",
  "__dsh_ptc_failure",
  "__dsh_ptc_makeNamespace",
  "__dsh_ptc_complete",
] as const;
const HELPER_NAME_SET: ReadonlySet<string> = new Set(HELPER_NAMES);

const RESERVED_WORDS: ReadonlySet<string> = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete",
  "do", "else", "enum", "export", "extends", "false", "finally", "for", "function", "if", "import",
  "in", "instanceof", "new", "null", "return", "super", "switch", "this", "throw", "true", "try",
  "typeof", "var", "void", "while", "with", "yield", "let", "static", "implements", "interface",
  "package", "private", "protected", "public", "arguments", "eval",
]);

type BindingErrorDescriptor = { name: string; memberNameProperty: string };

type BindingConfig = {
  global: string;
  functions: string[];
  errorClass?: BindingErrorDescriptor;
};

type PendingCall = {
  run: number;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
};

type CompletionState =
  | { kind: "none" }
  | { kind: "undefined" }
  | { kind: "invalid" }
  | { kind: "limit" }
  | { kind: "value"; value: unknown };

type RunState = {
  run: number;
  discard: boolean;
  bindings: BindingConfig[];
  bindingsByGlobal: Map<string, BindingConfig>;
  maxOutputBytes: number;
  trim: boolean;
  outputBytes: number;
  outputOverflow: boolean;
  completion: CompletionState;
};

const textEncoder = new TextEncoder();

function utf8Length(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function writeFrame(message: unknown): void {
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  } catch (error) {
    diagnostic(`failed to write frame: ${errorMessage(error)}`);
  }
}

function diagnostic(message: string): void {
  try {
    process.stderr.write(`[psychoscript-worker] ${message}\n`);
  } catch {
    // stderr is diagnostic only; losing it must not break the protocol.
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return "unknown error";
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function snapshotLossless(input: unknown) {
  try { return { ok: true as const, value: copyJson(input, 64 << 20) }; }
  catch { return { ok: false as const }; }
}

function makeBridge() {
  const call = Host.fn(async (args: ReadonlyArray<any>, callInfo: any) => hostCall(args, callInfo), { type: "async" });
  const format = Host.fn((args: ReadonlyArray<any>) => hostFormat(args));
  const emitText = Host.fn((args: ReadonlyArray<any>) => {
    hostEmitText(args[0]);
    return undefined;
  });
  const emitImage = Host.fn((args: ReadonlyArray<any>) => {
    hostEmitImage(args[0]);
    return undefined;
  });
  const setCompletion = Host.fn((args: ReadonlyArray<any>) => {
    hostSetCompletion(args.length > 0 ? args[0] : undefined);
    return undefined;
  });
  const completionFailed = Host.fn(() => {
    if (state !== undefined) state.completion = { kind: "invalid" };
    return undefined;
  });
  return { call, format, emitText, emitImage, setCompletion, completionFailed };
}

let state: RunState | undefined;
let session: Runtime.Session;
let sessionReady: Promise<void> | undefined;
let nextCallId = 1;
const pending = new Map<number, PendingCall>();
let previousNamespaces = new Set<string>();
let previousErrorClasses = new Set<string>();
const storeData = new Map<string, Uint8Array>();
let storeSequence = 0;

const sessionStore = {
  put(bytes: Uint8Array): string {
    storeSequence += 1;
    const key = `ptc-${storeSequence}`;
    storeData.set(key, bytes);
    return key;
  },
  get(key: string): Uint8Array {
    const bytes = storeData.get(key);
    if (bytes === undefined) throw new Error(`unknown session store key '${key}'`);
    return bytes;
  },
};

const BOOTSTRAP_SOURCE = `
const require = undefined;
const Buffer = undefined;
const console = { log: (...args) => inspect(...args), warn: (...args) => inspect(...args), error: (...args) => inspect(...args) };
var __dsh_ptc_images = new WeakMap();
var __dsh_ptc_classes = new Map();
var __dsh_ptc_active_errors = new Map();
var __dsh_ptc_projections = new WeakMap();

class Image {
  constructor() { throw new Error("Only tools produce images"); }
}

// Validate inside the interpreter, before translation can invoke getters or
// drop non-enumerable properties. Only inspection may substitute images.
function __dsh_ptc_clone(value, images, stack = []) {
  if (value === null || typeof value !== "object") return value;
  if (__dsh_ptc_images.has(value)) {
    if (!images) throw new Error("Image is not JSON");
    images.push(__dsh_ptc_images.get(value));
    return "[Image]";
  }
  if (stack.length >= 96 || stack.includes(value)) throw new Error("Invalid JSON depth or cycle");
  const array = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  const keys = Object.keys(value);
  if ((array ? proto !== Array.prototype || keys.length !== value.length : proto !== null && proto !== Object.prototype)
    || Object.getOwnPropertySymbols(value).length !== 0
    || Object.getOwnPropertyNames(value).length !== keys.length + (array ? 1 : 0)) {
    throw new Error("Expected plain JSON");
  }
  const out = array ? [] : {};
  stack.push(value);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const prop = Object.getOwnPropertyDescriptor(value, key);
    if (!("value" in prop) || (array && key !== String(i))) throw new Error("Expected JSON data properties");
    const copy = __dsh_ptc_clone(prop.value, images, stack);
    if (array) out.push(copy);
    else Object.defineProperty(out, key, {value: copy, enumerable: true, configurable: true, writable: true});
  }
  stack.pop();
  return out;
}

function __dsh_ptc_same(a, b) {
  if (typeof a === "number" || typeof b === "number") {
    return typeof a === "number" && typeof b === "number" && Object.is(a, b);
  }
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  var aIsArray = Array.isArray(a);
  if (aIsArray !== Array.isArray(b)) return false;
  var aKeys = Object.keys(a);
  var bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length || Object.getOwnPropertySymbols(a).length ||
      Object.getOwnPropertyNames(a).length !== Object.getOwnPropertyNames(b).length) return false;
  if (aIsArray && aKeys.length !== a.length) return false;
  for (var i = 0; i < aKeys.length; i++) {
    var key = aKeys[i];
    if (key !== bKeys[i]) return false;
    var descriptor = Object.getOwnPropertyDescriptor(a, key);
    if (descriptor === undefined || !("value" in descriptor)) return false;
    if (!__dsh_ptc_same(descriptor.value, b[key])) return false;
  }
  return true;
}

function __dsh_ptc_beginRun() {
  __dsh_ptc_active_errors = new Map();
}

function __dsh_ptc_errorClass(name, memberProp) {
  var key = name + "\\u0000" + memberProp;
  var existing = __dsh_ptc_classes.get(key);
  if (existing !== undefined) return existing;
  var Made = class BindingError extends Error {
    constructor(memberName, message) {
      super(message);
      Object.defineProperty(this, "name", { value: name, enumerable: true });
      Object.defineProperty(this, memberProp, { value: memberName, enumerable: true });
    }
  };
  __dsh_ptc_classes.set(key, Made);
  return Made;
}

function __dsh_ptc_registerError(global, ctor) {
  __dsh_ptc_active_errors.set(global, ctor);
}

function __dsh_ptc_failure(global, name, error) {
  var message = "binding call failed";
  if (typeof error === "string") {
    message = error;
  } else if (error !== null && error !== undefined && typeof error.message === "string") {
    message = error.message;
  } else {
    try {
      message = String(error);
    } catch (ignored) {
      message = "binding call failed";
    }
  }
  if (
    message.indexOf("__dsh_ptc_host.call") !== -1 &&
    (message.indexOf("contains") !== -1 || message.indexOf("exceeds") !== -1 || message.indexOf("circular") !== -1)
  ) {
    message = "binding arguments must be lossless JSON";
  }
  var Ctor = __dsh_ptc_active_errors.get(global);
  if (Ctor !== undefined) return new Ctor(name, message);
  return new Error(message);
}

function __dsh_ptc_makeNamespace(global, names) {
  var ns = Object.create(null);
  var make = function (name) {
    Object.defineProperty(ns, name, {
      enumerable: true,
      writable: true,
      configurable: true,
      value: async function (args) {
        var result;
        try {
          result = await __dsh_ptc_host.call(global, name, __dsh_ptc_clone(args));
        } catch (error) {
          throw __dsh_ptc_failure(global, name, error);
        }
        if (result.image !== undefined) {
          const image = Object.freeze(Object.create(Image.prototype));
          __dsh_ptc_images.set(image, result.image);
          return image;
        }
        if (result.projection !== undefined) {
          __dsh_ptc_projections.set(result.value, {
            snapshot: __dsh_ptc_clone(result.value),
            text: result.projection
          });
        }
        return result.value;
      }
    });
  };
  for (var i = 0; i < names.length; i++) make(names[i]);
  return ns;
}

async function __dsh_ptc_complete(value) {
  try {
    __dsh_ptc_host.setCompletion(__dsh_ptc_clone(value));
  } catch (error) {
    __dsh_ptc_host.completionFailed();
  }
}

function inspect(...args) {
  var pending = [];
  var flush = function () {
    if (pending.length === 0) return;
    var line = pending.join(" ") + "\\n";
    pending.length = 0;
    __dsh_ptc_host.emitText(line);
  };
  for (var i = 0; i < args.length; i++) {
    var arg = args[i];
    if (arg !== null && typeof arg === "object") {
      var entry = __dsh_ptc_projections.get(arg);
      if (entry !== undefined && __dsh_ptc_same(arg, entry.snapshot)) {
        flush();
        if (entry.text.length > 0) {
          var text = entry.text;
          if (!text.endsWith("\\n")) text = text + "\\n";
          __dsh_ptc_host.emitText(text);
        }
        continue;
      }
    }
    if (__dsh_ptc_images.has(arg)) {
      flush();
      __dsh_ptc_host.emitImage(__dsh_ptc_images.get(arg));
      continue;
    }
    const images = [];
    let formatted;
    try { formatted = __dsh_ptc_host.format(__dsh_ptc_clone(arg, images)); }
    catch { formatted = "[non-JSON object]"; }
    pending.push(formatted);
    if (images.length) {
      flush();
      for (let j = 0; j < images.length; j++) __dsh_ptc_host.emitImage(images[j]);
    }
  }
  if (args.length === 0) {
    __dsh_ptc_host.emitText("\\n");
  } else {
    flush();
  }
}
`;

function ensureSession(): Promise<void> {
  if (sessionReady !== undefined) return sessionReady;
  sessionReady = (async () => {
    const runtime = Runtime.make({
      globalObject: { name: "globalThis" },
      typescript: true,
      translate: { functions: "mark", promises: "error", arrayBuffers: "bytes" },
      globals: () => ({ [BRIDGE_GLOBAL]: makeBridge() }),
    });
    session = runtime.experimental.session({ store: sessionStore, typescript: true });
    const init = await session.eval(BOOTSTRAP_SOURCE, { typescript: true });
    if (!init || init.ok !== true) {
      throw new Error(`worker bootstrap failed: ${init?.error?.message ?? "unknown error"}`);
    }
  })();
  return sessionReady;
}

function validateIdentifier(name: unknown): name is string {
  return typeof name === "string"
    && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)
    && !RESERVED_WORDS.has(name);
}

function normalizeBindings(input: unknown): { bindings: BindingConfig[]; problem?: string } {
  if (!Array.isArray(input)) return { bindings: [], problem: "bindings must be an array" };
  const bindings: BindingConfig[] = [];
  const byGlobal = new Map<string, BindingConfig>();
  for (const raw of input) {
    if (!isPlainRecord(raw) || !validateIdentifier(raw.global) || !Array.isArray(raw.functions)) {
      return { bindings: [], problem: "invalid binding namespace declaration" };
    }
    if (HELPER_NAME_SET.has(raw.global) || raw.global === BRIDGE_GLOBAL) {
      return { bindings: [], problem: `binding namespace '${raw.global}' collides with a runtime global` };
    }
    const entry: BindingConfig = {
      global: raw.global,
      functions: raw.functions.filter((name): name is string => typeof name === "string"),
    };
    if (raw.errorClass !== undefined) {
      const errorClass = raw.errorClass;
      if (!isPlainRecord(errorClass) || !validateIdentifier(errorClass.name)
        || typeof errorClass.memberNameProperty !== "string") {
        return { bindings: [], problem: "invalid binding error class declaration" };
      }
      if (HELPER_NAME_SET.has(errorClass.name) || errorClass.name === BRIDGE_GLOBAL) {
        return { bindings: [], problem: `error class '${errorClass.name}' collides with a runtime global` };
      }
      entry.errorClass = {
        name: errorClass.name,
        memberNameProperty: errorClass.memberNameProperty,
      };
    }
    const existing = byGlobal.get(entry.global);
    if (existing !== undefined) {
      existing.functions.push(...entry.functions);
      if (entry.errorClass !== undefined) existing.errorClass = entry.errorClass;
    } else {
      byGlobal.set(entry.global, entry);
      bindings.push(entry);
    }
  }
  return { bindings };
}

function buildInternalCell(bindings: BindingConfig[]): string {
  const lines: string[] = ["__dsh_ptc_beginRun();"];
  const currentNamespaces = new Set<string>();
  const currentErrorClasses = new Set<string>();
  for (const binding of bindings) currentNamespaces.add(binding.global);
  for (const binding of bindings) {
    if (binding.errorClass !== undefined) currentErrorClasses.add(binding.errorClass.name);
  }
  for (const old of previousNamespaces) {
    if (!currentNamespaces.has(old) && validateIdentifier(old) && !HELPER_NAME_SET.has(old)) {
      lines.push(`var ${old} = undefined;`);
    }
  }
  for (const old of previousErrorClasses) {
    if (!currentErrorClasses.has(old) && validateIdentifier(old) && !HELPER_NAME_SET.has(old)) {
      lines.push(`var ${old} = undefined;`);
    }
  }
  const declaredClasses = new Set<string>();
  for (const binding of bindings) {
    lines.push(
      `var ${binding.global} = __dsh_ptc_makeNamespace(${JSON.stringify(binding.global)}, ${JSON.stringify(binding.functions)});`,
    );
    if (binding.errorClass !== undefined) {
      const { name, memberNameProperty } = binding.errorClass;
      if (!declaredClasses.has(name)) {
        lines.push(
          `var ${name} = __dsh_ptc_errorClass(${JSON.stringify(name)}, ${JSON.stringify(memberNameProperty)});`,
        );
        declaredClasses.add(name);
      }
      lines.push(
        `__dsh_ptc_registerError(${JSON.stringify(binding.global)}, __dsh_ptc_errorClass(${JSON.stringify(name)}, ${JSON.stringify(memberNameProperty)}));`,
      );
    }
  }
  previousNamespaces = currentNamespaces;
  previousErrorClasses = currentErrorClasses;
  return lines.join("\n");
}

function collectPatternNames(pattern: any, names: Set<string>): void {
  if (!pattern || typeof pattern !== "object") return;
  switch (pattern.type) {
    case "Identifier":
      names.add(pattern.name);
      break;
    case "ObjectPattern":
      for (const prop of pattern.properties ?? []) {
        if (prop.type === "RestElement") collectPatternNames(prop.argument, names);
        else collectPatternNames(prop.value, names);
      }
      break;
    case "ArrayPattern":
      for (const el of pattern.elements ?? []) {
        if (el) collectPatternNames(el.type === "RestElement" ? el.argument : el, names);
      }
      break;
    case "AssignmentPattern":
      collectPatternNames(pattern.left, names);
      break;
    case "RestElement":
      collectPatternNames(pattern.argument, names);
      break;
  }
}

function collectTopLevelDeclarations(program: any): Set<string> {
  const names = new Set<string>();
  for (const stmt of program?.body ?? []) {
    if (!stmt || typeof stmt !== "object") continue;
    if (stmt.type === "VariableDeclaration") {
      for (const decl of stmt.declarations ?? []) collectPatternNames(decl.id, names);
    } else if ((stmt.type === "FunctionDeclaration" || stmt.type === "ClassDeclaration") && stmt.id?.name) {
      names.add(stmt.id.name);
    }
  }
  return names;
}

function hasTopLevelReturn(node: any): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((item) => hasTopLevelReturn(item));
  if (typeof node.type === "string") {
    if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") {
      return false;
    }
    if (node.type === "ReturnStatement") return true;
  }
  for (const key of Object.keys(node)) {
    if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
    const child = node[key];
    if (child && typeof child === "object" && hasTopLevelReturn(child)) return true;
  }
  return false;
}

function prepareProgram(code: string, discard: boolean, bindings: BindingConfig[]):
  | { ok: true; program: string }
  | { ok: false; message: string } {
  let parsed: any;
  try {
    parsed = parseProgram(code, { typescript: true });
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
  if (!parsed || parsed.ok !== true) {
    // Let the session compile report its exact parse/unsupported-syntax diagnostic.
    return { ok: true, program: code };
  }
  const program = parsed.program;
  if (hasTopLevelReturn(program)) {
    return {
      ok: false,
      message: "SyntaxError: Top-level return is not supported. Return the result with the final expression instead.",
    };
  }
  const protectedNames = new Set<string>(HELPER_NAMES);
  protectedNames.add(BRIDGE_GLOBAL);
  for (const binding of bindings) {
    protectedNames.add(binding.global);
    if (binding.errorClass !== undefined) protectedNames.add(binding.errorClass.name);
  }
  for (const name of collectTopLevelDeclarations(program)) {
    if (protectedNames.has(name)) {
      return { ok: false, message: `SyntaxError: Cannot declare top-level '${name}' because it is a host global.` };
    }
  }
  if (discard) return { ok: true, program: `${code}\n;0` };
  const body: any[] = program.body ?? [];
  const last = body[body.length - 1];
  if (last && last.type === "ExpressionStatement"
    && typeof last.start === "number" && typeof last.end === "number") {
    let expression = code.slice(last.start, last.end);
    while (expression.length > 0) {
      const marker = expression[expression.length - 1];
      if (marker === ";" || marker === " " || marker === "\t" || marker === "\n" || marker === "\r") {
        expression = expression.slice(0, -1);
      } else {
        break;
      }
    }
    const wrapped = `await __dsh_ptc_complete(await (${expression}))`;
    return { ok: true, program: `${code.slice(0, last.start)}${wrapped}${code.slice(last.end)}` };
  }
  return { ok: true, program: code };
}

function hostCall(args: ReadonlyArray<any>, callInfo: any): Promise<unknown> {
  const current = state;
  if (current === undefined) return Promise.reject(new Error("no active run"));
  const global = args[0];
  const name = args[1];
  const rawArgs = args[2];
  if (typeof global !== "string" || typeof name !== "string") {
    return Promise.reject(new Error("binding call requires string global and member names"));
  }
  const binding = current.bindingsByGlobal.get(global);
  if (binding === undefined || !binding.functions.includes(name)) {
    return Promise.reject(new Error(`Binding '${global}.${name}' is not available`));
  }
  const snapshot = snapshotLossless(rawArgs);
  if (!snapshot.ok) return Promise.reject(new Error("binding arguments must be lossless JSON"));
  const id = nextCallId;
  nextCallId += 1;
  return new Promise<unknown>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      if (signal !== undefined) signal.removeEventListener("abort", onAbort);
    };
    const finish = (): boolean => {
      if (settled) return false;
      settled = true;
      cleanup();
      pending.delete(id);
      return true;
    };
    const onAbort = (): void => {
      if (!finish()) return;
      reject(new Error("binding call aborted"));
    };
    const signal = callInfo?.signal as AbortSignal | undefined;
    if (signal !== undefined) {
      if (signal.aborted) {
        settled = true;
        reject(new Error("binding call aborted"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    pending.set(id, {
      run: current.run,
      resolve: (value) => {
        if (!finish()) return;
        resolve(value);
      },
      reject: (error) => {
        if (!finish()) return;
        reject(error);
      },
      cleanup,
    });
    writeFrame({
      type: "call",
      run: current.run,
      id,
      global,
      name,
      args: snapshot.value,
    });
  });
}

function handleReply(message: any): void {
  if (!isPlainRecord(message)) return;
  const current = state;
  if (current === undefined) return;
  if (typeof message.run !== "number" || typeof message.id !== "number") return;
  if (message.run !== current.run) return;
  const entry = pending.get(message.id);
  if (entry === undefined || entry.run !== current.run) return;
  if (message.ok === true) {
    const hasImage = Object.prototype.hasOwnProperty.call(message, "image");
    const hasValue = Object.prototype.hasOwnProperty.call(message, "value");
    if (hasImage) {
      if (typeof message.image !== "string" || message.image.length === 0 || hasValue
        || Object.prototype.hasOwnProperty.call(message, "projection")) {
        entry.reject(new Error("binding resolution must be lossless JSON"));
        return;
      }
      entry.resolve({ image: message.image });
      return;
    }
    if (!hasValue) {
      entry.reject(new Error("binding resolution must be lossless JSON"));
      return;
    }
    const snapshot = snapshotLossless(message.value);
    if (!snapshot.ok) {
      entry.reject(new Error("binding resolution must be lossless JSON"));
      return;
    }
    const hasProjection = message.projection !== undefined;
    if (hasProjection) {
      if (typeof message.projection !== "string"
        || snapshot.value === null || typeof snapshot.value !== "object") {
        entry.reject(new Error("binding inspection requires lossless JSON data"));
        return;
      }
      entry.resolve({ value: snapshot.value, projection: message.projection });
      return;
    }
    entry.resolve({ value: snapshot.value });
    return;
  }
  if (message.ok === false) {
    const text = typeof message.message === "string" ? message.message : errorMessage(message.message);
    entry.reject(new Error(text));
    return;
  }
  entry.reject(new Error("invalid host reply"));
}

function hostEmitText(text: unknown): void {
  const current = state;
  if (current === undefined || typeof text !== "string") return;
  if (current.outputOverflow) return;
  writeFrame({ type: "output", run: current.run, text });
  current.outputBytes += utf8Length(text);
  if (current.outputBytes > current.maxOutputBytes) current.outputOverflow = true;
}

function hostEmitImage(handle: unknown): void {
  const current = state;
  if (current === undefined || typeof handle !== "string" || handle.length === 0) return;
  if (current.outputOverflow) return;
  writeFrame({ type: "output", run: current.run, image: handle });
  if (++current.outputBytes > current.maxOutputBytes) current.outputOverflow = true;
}

function hostSetCompletion(value: unknown): void {
  const current = state;
  if (current === undefined) return;
  if (value === undefined) {
    current.completion = { kind: "undefined" };
    return;
  }
  const snapshot = snapshotLossless(value);
  if (!snapshot.ok) {
    current.completion = { kind: "invalid" };
    return;
  }
  let bytes: number;
  try {
    bytes = utf8Length(JSON.stringify(snapshot.value));
  } catch {
    current.completion = { kind: "invalid" };
    return;
  }
  if (bytes > current.maxOutputBytes) {
    current.completion = { kind: "limit" };
    return;
  }
  current.completion = { kind: "value", value: snapshot.value };
}

function hostFormat(args: readonly unknown[]): string {
  if (!state || state.outputOverflow) return "";
  const value = args[0];
  return typeof value === "string" ? value : nodeInspect(value, { depth: null, customInspect: false });
}

function mapDiagnostic(error: any): { kind: string; message: string } {
  const kind = error?.kind === "TimeoutExceeded" ? "timeout" : "exception";
  const message = typeof error?.message === "string" && error.message.length > 0
    ? error.message
    : "Program execution failed.";
  return { kind, message };
}

function validateRunMessage(message: any): string | undefined {
  if (!isPlainRecord(message)) return "run message must be an object";
  if (typeof message.run !== "number" || !Number.isSafeInteger(message.run)) return "run must be an integer";
  if (typeof message.code !== "string") return "code must be a string";
  if (typeof message.discard !== "boolean") return "discard must be a boolean";
  if (message.timeoutMs !== null && (typeof message.timeoutMs !== "number" || !Number.isFinite(message.timeoutMs))) {
    return "timeoutMs must be a finite number or null";
  }
  if (!isPlainRecord(message.options)) return "options must be an object";
  const maxOutputBytes = message.options.maxOutputBytes;
  if (typeof maxOutputBytes !== "number" || !Number.isFinite(maxOutputBytes) || maxOutputBytes < 0) {
    return "options.maxOutputBytes must be a non-negative number";
  }
  return undefined;
}

async function executeRun(message: any): Promise<void> {
  const run = message?.run;
  let failure: { kind: string; message: string } | undefined;
  let completionOut: { has: boolean; value?: unknown } = { has: false };
  let stats: { unloaded: number; reloads: number } | undefined;

  const validation = validateRunMessage(message);
  if (validation !== undefined) {
    writeFrame({ type: "done", run: typeof run === "number" ? run : 0, error: { kind: "protocol", message: validation } });
    return;
  }

  const normalized = normalizeBindings(message.bindings);
  if (normalized.problem !== undefined) {
    writeFrame({ type: "done", run, error: { kind: "protocol", message: normalized.problem } });
    return;
  }
  const bindings = normalized.bindings;
  const bindingsByGlobal = new Map<string, BindingConfig>();
  for (const binding of bindings) bindingsByGlobal.set(binding.global, binding);
  const maxOutputBytes = message.options.maxOutputBytes;
  const current: RunState = {
    run,
    discard: message.discard,
    bindings,
    bindingsByGlobal,
    maxOutputBytes,
    trim: message.options.trim === true,
    outputBytes: 0,
    outputOverflow: false,
    completion: { kind: "none" },
  };
  state = current;

  try {
    const prepared = prepareProgram(message.code, message.discard, bindings);
    if (!prepared.ok) {
      failure = { kind: "exception", message: prepared.message };
    } else {
      await ensureSession();
      const internal = buildInternalCell(bindings);
      const internalResult = await session.eval(internal, { typescript: true });
      if (!internalResult || internalResult.ok !== true) {
        failure = mapDiagnostic(internalResult?.error);
      } else {
        const controller = new AbortController();
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (typeof message.timeoutMs === "number") {
          timer = setTimeout(() => {
            timedOut = true;
            try {
              controller.abort();
            } catch {
              // An already-aborted controller is harmless.
            }
          }, Math.max(0, message.timeoutMs));
        }
        let result: any;
        let thrown: unknown;
        let didThrow = false;
        try {
          result = await session.eval(prepared.program, { typescript: true, signal: controller.signal });
        } catch (error) {
          didThrow = true;
          thrown = error;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        if (didThrow) {
          if (timedOut) {
            failure = { kind: "timeout", message: `Execution timed out after ${message.timeoutMs}ms.` };
          } else if (thrown !== null && typeof thrown === "object" && (thrown as any).name === "AbortError") {
            failure = { kind: "abort", message: "The run was aborted." };
          } else {
            failure = { kind: "exception", message: errorMessage(thrown) };
          }
        } else if (!result || result.ok !== true) {
          failure = mapDiagnostic(result?.error);
        } else if (!message.discard) {
          const completion = current.completion;
          if (completion.kind === "invalid") {
            failure = { kind: "invalid-output", message: "program completion must be lossless JSON" };
          } else if (completion.kind === "limit") {
            failure = { kind: "output-limit", message: `completion value exceeded ${maxOutputBytes} bytes` };
          } else if (completion.kind === "value") {
            completionOut = { has: true, value: completion.value };
          }
        }
        if (current.trim && !failure) {
          try {
            const trimmed = await session.trim({ all: true });
            const live = new Set(session.bindings().map(binding => binding.storeKey));
            for (const key of storeData.keys()) if (!live.has(key)) storeData.delete(key);
            // Do not count unloading the bootstrap itself as evidence of guest eviction.
            const internal = new Set(["require", "Buffer", "console", ...HELPER_NAMES, ...previousNamespaces, ...previousErrorClasses]);
            const unloaded = trimmed.unloaded.flatMap(group => group.names).filter(name => !internal.has(name)).length;
            stats = { unloaded, reloads: trimmed.reloads };
          } catch (error) {
            failure = { kind: "protocol", message: `Session trim failed: ${errorMessage(error)}` };
          }
        }
      }
    }
  } catch (error) {
    if (failure === undefined) failure = { kind: "exception", message: errorMessage(error) };
  } finally {
    const done: Record<string, unknown> = { type: "done", run };
    if (failure !== undefined) done.error = failure;
    else if (completionOut.has) done.value = completionOut.value;
    if (stats !== undefined) done.stats = stats;
    writeFrame(done);
    pending.clear();
    state = undefined;
    nextCallId = 1;
  }
}

const queued: any[] = [];
let pumping = false;
let stdinClosed = false;

async function pump(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    while (queued.length > 0) {
      const message = queued.shift();
      await executeRun(message);
    }
  } finally {
    pumping = false;
    if (queued.length > 0) {
      void pump();
    } else if (stdinClosed) {
      process.exitCode = 0;
    }
  }
}

let inputBuffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  inputBuffer += chunk;
  let newline = inputBuffer.indexOf("\n");
  while (newline !== -1) {
    let line = inputBuffer.slice(0, newline);
    inputBuffer = inputBuffer.slice(newline + 1);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.length > 0) handleLine(line);
    newline = inputBuffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  if (inputBuffer.length > 0) {
    const line = inputBuffer.endsWith("\r") ? inputBuffer.slice(0, -1) : inputBuffer;
    inputBuffer = "";
    if (line.length > 0) handleLine(line);
  }
  stdinClosed = true;
  if (!pumping && queued.length === 0) process.exitCode = 0;
});
process.stdin.resume();

function handleLine(line: string): void {
  let message: any;
  try {
    message = JSON.parse(line);
  } catch (error) {
    diagnostic(`ignoring malformed input line: ${errorMessage(error)}`);
    return;
  }
  if (!isPlainRecord(message)) return;
  if (message.type === "reply") {
    handleReply(message);
    return;
  }
  if (message.type === "run") {
    queued.push(message);
    void pump();
    return;
  }
  diagnostic(`ignoring unknown frame type '${String(message.type)}'`);
}
