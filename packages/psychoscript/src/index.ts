import { resolve } from "node:path";
import { Runtime, type Options } from "../../shared/src/runtime.ts";
import { provider } from "../../shared/src/provider.ts";
import { invalid } from "../../shared/src/bindings.ts";

export function createRuntime(options: Options & { bun?: string; worker?: string } = {}) {
  for (const key of ["fuel", "refill", "maxFuel", "memoryBytes"] as const) {
    if (options[key] !== undefined) invalid(`Psychoscript does not support ${key}`);
  }
  return new Runtime({
    executable: options.bun ?? process.env.PTC_BUN ?? Bun.which("bun") ?? "",
    args: ["--no-env-file", "--no-install", options.worker ?? resolve(import.meta.dirname, "worker.ts")],
    cwd: import.meta.dirname,
    instructions: "Psychoscript: redeclaration can replace an earlier binding. An unreachable promise may fail as a deadlock before timeout.",
  }, options);
}

export const PsychoscriptRuntime = provider<NonNullable<Parameters<typeof createRuntime>[0]>>(createRuntime);
export default PsychoscriptRuntime;
