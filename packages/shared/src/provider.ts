import { PtcRuntime, type PtcRunRequest, type PtcRunSpec } from "@deepseek-ai/dsh-ptc-runtime";
import type { Context } from "@deepseek-ai/cordis";
import type { Options, Runtime } from "./runtime.ts";

// A Cordis service is accessed through proxies. Keep mutable process state in a
// separate controller, and use the base class callback for stable event identity.
export function provider<T extends Options>(create: (config: T) => Runtime) {
  return class Provider extends PtcRuntime {
    readonly language = "typescript";
    readonly isolation = "process";
    readonly controller: Runtime;
    constructor(ctx: Context, options: T) {
      super(ctx);
      this.controller = create({ ...options, onStateLost: this.reportStateLoss });
      ctx.effect(() => () => this.controller.dispose());
    }
    override get programFormat(): "repl" { return this.controller.programFormat; }
    override get retainsState() { return this.controller.retainsState; }
    override get timeout() { return this.controller.timeout; }
    override get executionInstructions() { return this.controller.executionInstructions; }
    resolve(request: PtcRunRequest) { return this.controller.resolve(request); }
    run(spec: PtcRunSpec) { return this.controller.run(spec); }
    override registerEnvironmentInitializer(program: string) { return this.controller.registerEnvironmentInitializer(program); }
    override workerStats() { return this.controller.workerStats(); }
    override release(owner: object) { return this.controller.release(owner); }
    override evictIdleWorkers() { return this.controller.evictIdleWorkers(); }
  };
}
