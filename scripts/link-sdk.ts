// Link built SDK peers only. Never install or rewrite packages in the host checkout.
import { mkdir, realpath, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const host = resolve(process.env.BSH_ROOT ?? join(root, "../beepseek-harness"));
const scope = join(root, "node_modules/@deepseek-ai");
await mkdir(scope, { recursive: true });
for (const dir of [
  "vendor/cordis", "packages/ptc-runtime/ptc-runtime", "packages/core/tools",
  "packages/core/tool-registry-ptc", "packages/core/scope", "packages/host/webserver",
  "vendor/schemastery", "packages/preset/agent-preset-registry", "packages/boot/plugin-manager",
  "packages/core/agent", "packages/interaction/user-approval", "packages/sandbox/sandbox-policy",
]) {
  const source = await realpath(join(host, dir));
  const { name, types } = await Bun.file(join(source, "package.json")).json();
  if (!/^@deepseek-ai[/][a-z-]+$/.test(name) || !await Bun.file(join(source, types)).exists()) {
    throw new Error(`Build ${dir} in BSH before linking its SDK`);
  }
  const target = join(root, "node_modules", name);
  try { await symlink(source, target, "dir"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || await realpath(target) !== source) throw error;
  }
  console.log(`Linked ${name}`);
}
