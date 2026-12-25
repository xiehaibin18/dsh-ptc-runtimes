// Upstream generates code and pinned Unicode data; a handwritten Cargo manifest
// against the raw jillclimb checkout is not equivalent to its Bazel export.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const revision = "e5474ac9121e949be6c1de8c71cf2e58aa5415dc";
const root = resolve(import.meta.dirname, "..");
const local = join(root, ".local");
const checkout = join(local, "jillclimb");
const origin = "https://github.com/openai/jillclimb.git";
mkdirSync(local, { recursive: true });
if (!existsSync(checkout)) {
  execFileSync("git", ["init", "-q", checkout]);
  execFileSync("git", ["fetch", "--depth=1", origin, revision], { cwd: checkout, stdio: "inherit" });
  execFileSync("git", ["checkout", "--detach", "FETCH_HEAD"], { cwd: checkout, stdio: "inherit" });
}
const git = (...args: string[]) => execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
if (git("rev-parse", "HEAD") !== revision || git("status", "--porcelain")) {
  throw Error(`Expected a clean jillclimb checkout at ${revision} in ${checkout}`);
}
const version = (await Bun.file(join(checkout, ".bazelversion")).text()).trim();
const darwin = join(local, `bazel-${version}-darwin-arm64`);
const bazel = process.env.BAZEL ?? (existsSync(darwin) ? darwin : "bazel");
const dist = process.env.JC_DISTDIR ?? join(local, "distdir");
const config = process.env.JC_DOWNLOADER_CONFIG;
execFileSync(bazel, [
  "--batch", `--output_user_root=${join(local, "bzl")}`, "--host_jvm_args=-Xmx1300m", "build",
  ...(config ? [`--downloader_config=${resolve(config)}`] : []),
  ...(existsSync(dist) ? [`--distdir=${resolve(dist)}`] : []),
  "--jobs=1", "--loading_phase_threads=2", "--local_resources=cpu=1", "--local_resources=memory=3000",
  "//:cargo_workspace",
], { cwd: checkout, stdio: "inherit" });

const cargoHome = join(local, "cargo");
const bundled = existsSync(join(cargoHome, "bin/cargo"));
const env = bundled ? { ...process.env, CARGO_HOME: cargoHome, RUSTUP_HOME: join(local, "rustup"),
  PATH: `${join(cargoHome, "bin")}:${process.env.PATH}` } : process.env;
const release = process.argv.includes("--release");
execFileSync("cargo", ["build", "--locked", "-j1", ...(release ? ["--release"] : []), "--manifest-path", "packages/jillclimb/rust/Cargo.toml"],
  { cwd: root, env: { ...env, CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "1" }, stdio: "inherit" });
