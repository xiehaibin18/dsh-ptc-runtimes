import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { Options } from "../../shared/src/runtime.ts";
import { PsychoscriptRuntime } from "../../psychoscript/src/index.ts";
import { budgets, executable, psConfig } from "./config.ts";

export default class PackagedPsychoscript extends PsychoscriptRuntime {
  static Config = psConfig;
  constructor(ctx: Context, config: Options) {
    const worker = join(import.meta.dirname, "worker.js");
    accessSync(worker, constants.R_OK);
    const bun = executable(process.env.PTC_BUN ?? Bun.which("bun"), "Bun (set PTC_BUN)");
    super(ctx, { ...budgets(config, "psychoscript"), bun, worker });
  }
}
