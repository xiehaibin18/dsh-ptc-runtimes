import { transformSync } from "amaro";
import { resolve } from "node:path";
import { Runtime, type Options } from "../../shared/src/runtime.ts";
import { provider } from "../../shared/src/provider.ts";

export function createRuntime(options: Options & { binary?: string } = {}) {
  return new Runtime({
    executable: options.binary ?? resolve(import.meta.dirname, "../rust/target/debug/ptc-jillclimb"),
    args: [], cwd: import.meta.dirname,
    prepare: program => transformSync(program, { mode: "strip-only" }).code,
    instructions: "jillclimb: fuel and live memory are bounded. Use parentheses for object completions. Redeclaring a lexical binding can be a syntax error. " +
      "For large or many-line inputs, aggregate shards incrementally. Avoid heavy regex and deep copies. " +
      "Split work across run_code calls when needed: fuel is per call and exhaustion loses state. " +
      "For complete reads, compare the last returned line number with totalLines. Continue from that number + 1 until EOF; a single read may be partial.",
  }, options);
}

export const JillclimbRuntime = provider<NonNullable<Parameters<typeof createRuntime>[0]>>(createRuntime);
export default JillclimbRuntime;
