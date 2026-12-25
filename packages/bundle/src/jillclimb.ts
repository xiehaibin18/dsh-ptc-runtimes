import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { Options } from "../../shared/src/runtime.ts";
import { JillclimbRuntime } from "../../jillclimb/src/index.ts";
import { budgets, executable, jcConfig } from "./config.ts";

export default class PackagedJillclimb extends JillclimbRuntime {
  static Config = jcConfig;
  constructor(ctx: Context, config: Options) {
    if (process.platform !== "darwin" || process.arch !== "arm64") throw Error("jillclimb requires macOS arm64");
    const binary = executable(join(import.meta.dirname, "bin/ptc-jillclimb"), "jillclimb");
    super(ctx, { ...budgets(config, "jillclimb"), binary });
  }
}
