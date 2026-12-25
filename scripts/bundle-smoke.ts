import { resolve } from "node:path";
import { isolatedHost } from "./aot-host.ts";

const root = resolve(import.meta.dirname, "..");
const manifest = await Bun.file(resolve(root, "packages/bundle/package.json")).json();
const archive = resolve(root, `dist/${manifest.name}-${manifest.version}-darwin-arm64.tgz`);
if (!await Bun.file(archive).exists()) throw Error("Run bun run pack:bundle first");
const bench = process.argv.includes("--bench");
const idle = process.argv.includes("--idle") || process.argv.includes("--idle-check");
await isolatedHost("tests/aot/bundle.ts", async visit => {
  const config = { PTC_ARCHIVE: archive, PTC_EXPECT_VERSION: manifest.version };
  console.log(JSON.stringify(await visit("install", config)));
  if (!bench) {
    for (const phase of ["broken", "verify", "disabled", "remove", "absent"]) {
      const result = await visit(phase, phase === "broken" ? { ...config, PTC_BUN: "/nonexistent/ptc-bun" } : config);
      console.log(JSON.stringify(result));
    }
    return;
  }
  const duration = process.argv.includes("--idle-check") ? "1000" : "600000";
  const results = [];
  // Fresh AOT host per engine to avoid charging a previous engine’s heap to the next.
  if (!idle) for (const engine of ["bun", "psychoscript", "jillclimb"]) {
    const result = await visit("bench", { ...config, PTC_BENCH_ENGINE: engine });
    results.push(result.measurement);
  }
  const report = idle ? await visit("idle", { ...config, PTC_IDLE_MS: duration }) : { results };
  const filename = idle ? `idle-${duration}` : "run";
  const path = resolve(root, `benchmarks/results/${filename}.json`);
  await Bun.write(path, JSON.stringify(report, null, 2) + "\n");
  console.log(path);
});
