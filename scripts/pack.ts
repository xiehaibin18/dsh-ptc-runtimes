// Stage only runtime assets; the installed tarball has no dev tree or install hooks.
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { createHash } from "node:crypto";

const root = resolve(import.meta.dirname, "..");
const bundle = join(root, "packages/bundle");
const dist = join(root, "dist");
const jc = join(root, ".local/jillclimb");
const target = join(root, "packages/jillclimb/rust/target/release/ptc-jillclimb");
const manifest = await Bun.file(join(bundle, "package.json")).json();
if (process.platform !== "darwin" || process.arch !== "arm64") throw Error("Build on macOS arm64");
if (!existsSync(target)) throw Error("Run bun run build:release first");
execFileSync("/usr/bin/codesign", ["--verify", target]);
const local = join(root, ".local/cargo");
const env = existsSync(join(local, "bin/cargo")) ? { ...process.env, CARGO_HOME: local,
  RUSTUP_HOME: join(root, ".local/rustup"), PATH: `${local}/bin:${process.env.PATH}` } : process.env;
const metadata = JSON.parse(execFileSync("cargo", ["metadata", "--locked", "--offline", "--format-version", "1",
  "--manifest-path", "packages/jillclimb/rust/Cargo.toml"], { cwd: root, env, encoding: "utf8", maxBuffer: 32 << 20 }));

function notices(out: string) {
  const copy = (src: string, name: string) => {
    const file = join(out, "notices", name);
    mkdirSync(dirname(file), { recursive: true });
    copyFileSync(src, file);
  };
  const ps = realpathSync(join(root, "packages/psychoscript/node_modules/psychoscript"));
  const amaro = join(root, "packages/jillclimb/node_modules/amaro");
  copy(join(ps, "LICENSE"), "psychoscript/LICENSE");
  copy(join(dirname(Bun.resolveSync("acorn/package.json", ps)), "LICENSE"), "acorn/LICENSE");
  copy(join(amaro, "LICENSE.md"), "amaro/LICENSE.md");
  copy(join(amaro, "dist/LICENSE"), "amaro/SWC-LICENSE");
  for (const file of ["LICENSE", "NOTICE", "jillclimb/runtime/builtins/lunar/vendor/icu4x/LICENSE",
    "jillclimb/runtime/builtins/time_zone/LICENSE", "build/generators/ucd/LICENSE", "build/generators/ucd/CLDR_LICENSE"]) {
    copy(join(jc, file), `jillclimb/${file}`);
  }
  for (const dep of metadata.packages) {
    if (!dep.source) continue;
    if (!dep.license?.includes("MIT")) throw Error(`Review license for ${dep.name}`);
    for (const file of ["LICENSE-MIT", ...(dep.license.includes("Unicode") ? ["LICENSE-UNICODE"] : [])]) {
      copy(join(dirname(dep.manifest_path), file), `rust/${dep.name}-${dep.version}/${file}`);
    }
  }
}

mkdirSync(dist, { recursive: true });
const stage = mkdtempSync(join(dist, ".pack-"));
const out = join(stage, "package");
const archive = join(dist, `${manifest.name}-${manifest.version}-darwin-arm64.tgz`);
try {
  mkdirSync(join(out, "bin"), { recursive: true });
  for (const name of ["package.json", "cordis.patch.yml", "locale", "icon.svg", "README.md"]) {
    cpSync(join(bundle, name), join(out, name), { recursive: true });
  }
  copyFileSync(join(root, "LICENSE"), join(out, "LICENSE"));
  copyFileSync(target, join(out, "bin/ptc-jillclimb"));
  chmodSync(join(out, "bin/ptc-jillclimb"), 0o755);
  notices(out);
  // Preserve the host SDK constructors and service identity. Bundle the engines only.
  for (const file of ["bundle/src/psychoscript.ts", "bundle/src/jillclimb.ts", "bundle/src/registry.ts", "psychoscript/src/worker.ts"]) {
    const build = await Bun.build({ entrypoints: [join(root, "packages", file)], outdir: out,
      target: "bun", format: "esm", external: ["@deepseek-ai/*"], throw: false });
    if (!build.success) throw new AggregateError(build.logs, `Cannot bundle ${file}`);
  }
  execFileSync("/usr/bin/tar", ["-czf", archive, "-C", stage, "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  console.log(archive, createHash("sha256").update(await Bun.file(archive).bytes()).digest("hex"));
} finally {
  if (dirname(stage) === dist && stage.startsWith(join(dist, ".pack-"))) rmSync(stage, { recursive: true });
}
