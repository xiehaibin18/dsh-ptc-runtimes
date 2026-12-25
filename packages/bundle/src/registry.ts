import type { Context } from "@deepseek-ai/cordis";
import { scopeOf, type ScopeKey } from "@deepseek-ai/dsh-scope";
import { PtcToolRegistry, Config } from "@deepseek-ai/dsh-tool-registry-ptc";
import type { ToolDefinition, ToolRegistry } from "@deepseek-ai/dsh-tools";

export { Config };
export const inject = ["tools", "systemPrompt", "ptcRuntime"];

const workerTools = new Set([
  "read", "read_image", "glob", "grep", "write", "edit", "apply_patch", "str_replace_editor",
  "bash", "web_fetch", "web_search",
]);

// tools.restrict only masks inherited definitions. Agent-local registrations (e.g. a
// desktop program) must not become a second execution path inside a worker preset.
class WorkerRegistry extends PtcToolRegistry {
  constructor(ctx: Context, config: Config, private readonly preset: ScopeKey) {
    super(ctx, { name: "run_code", host: "bound", config });
  }

  override include(source: Pick<ToolRegistry, "get" | "getAll">) {
    const allowed = (tool: ToolDefinition, viewer?: ScopeKey) => {
      // Permit the caller’s local result sink only when it was explicitly registered.
      if (tool.name === "structured_output") return !!viewer && !source.get(tool.name, this.preset);
      return workerTools.has(tool.name) && source.get(tool.name, this.preset) === tool;
    };
    return super.include({
      get: (name, viewer) => {
        const tool = source.get(name, viewer);
        return tool && allowed(tool, viewer) ? tool : undefined;
      },
      getAll: viewer => source.getAll(viewer).filter(tool => allowed(tool, viewer)),
    });
  }
}

export function apply(ctx: Context, config: Config) {
  const preset = scopeOf(ctx);
  if (!preset) throw Error("Worker registry requires an isolated preset scope");
  new WorkerRegistry(ctx, config, preset).mountRoot();
}
