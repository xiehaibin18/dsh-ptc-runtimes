# dsh-ptc-runtimes

English | [简体中文](README.zh-CN.md) · [Design](DESIGN.md) · [Conformance report (中文)](docs/CONFORMANCE.md) · [Bundle guide (中文)](docs/BUNDLE.md) · [Measurements (中文)](docs/BENCHMARKS.md)

Two optional Programmatic Tool Calling (PTC) providers for BeepSeek Harness. **Local installation and removal tested on macOS arm64, BSH Web 0.4.0-alpha.1.** Adds lightweight `ptc-psychoscript` and `ptc-jillclimb` presets without changing native `ptc` or Swarm defaults.

| Provider | Worker and controls |
| --- | --- |
| [Psychoscript](packages/psychoscript/src/index.ts) | Bun child running a persistent Psychoscript 0.21.0 session. Optional `trim: true` unloads eligible bindings into an in-process store. |
| [jillclimb](packages/jillclimb/src/index.ts) | Rust child with an isolated Realm. `fuel`, `refill`, `maxFuel` and `memoryBytes` bound guest work and live engine memory. |

Both support erasable TypeScript, top-level `await`, `inspect()` and current host bindings. Each retained owner has its own process. No Node/Bun APIs, module imports, OS sandbox enforcement or automatic fallback. [Synthetic measurements](docs/BENCHMARKS.md#环境与复现) do not establish model quality, cost or end-to-end performance.

## Use the local bundle

Use the target profile’s plugin manager with the absolute path to `dist/dsh-ptc-runtimes-0.1.2-darwin-arm64.tgz`, not the source directory. Requires pnpm. PS needs Bun 1.5 (`PTC_BUN` override); JC ships a native binary and needs no local compilation. Trusted local builds only; not notarized. End affected sessions before disabling or removing the bundle.

**v0.1.2** avoids a redundant deep copy for eligible incoming jillclimb projections. The preset still allows 100M fuel per call and detects changes before reusing display text. For complete reads, page from the last returned line + 1 up to `totalLines`. Check existing profile overrides. See [fuel and projection measurements (中文)](docs/FUEL.md).

Real Agents exercised a restricted tool set. For these presets release the isolated provider via `agentPresets.serviceFor(agent, "ptcRuntime")`, not the host service.

**[v0.1.2 remains frozen](DESIGN.md#63-冻结基线与角色试验).** [P7](docs/BENCHMARKS.md#p7) and [Stage D](docs/BENCHMARKS.md#stage-d) are complete. The bundle is enabled in the local BSH Web profile. Swarm still defaults to `none` without tools and `direct` with tools. Consider explicit `jillclimb` for batch reviews, not as a blanket switch for all workers. See [role selection (中文)](DESIGN.md#64-联合验收与角色选择).

## Build and verify

Use Bun 1.5 and an **already built** [BSH checkout](DESIGN.md#7-参考基线与待决事项) at `../beepseek-harness` or set `BSH_ROOT` to its absolute path. Run from this repository root. The SDK step links the host’s built packages into local `node_modules`; it does not build or install anything in BSH.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run sdk
```

For both providers, also install Git, Bazel 9.3.3 (or set `BAZEL` to the executable), a Rust toolchain with Cargo and the platform linker. The first build fetches a [pinned revision](scripts/build-jc.ts), generates its official Cargo workspace under `.local/` and builds the worker with the lockfile. Allow time and disk space for Bazel. Run serially:

```sh
bun run build:jc
bun run check
bun run test
bun run smoke
```

The smoke test requires the matching BSH `apps/cli/lib/dsh-web-aot` or an absolute `BSH_AOT` override. It starts a temporary authenticated loopback host and checks direct calls, native PTC and both isolated providers. It does not need model credentials.

The following build steps are for a separate development checkout. `pack:bundle` overwrites the same-version archive; do not run it over the frozen baseline. The last three commands are optional benchmarks. The idle experiment takes ten minutes.

```sh
bun run build:release
bun run pack:bundle
bun run smoke:bundle
bun run bench:fuel
bun run bench
bun run bench --idle
```

For a **Rust-free** check after SDK linking, run just the Psychoscript tests and, if the AOT binary is available, the two host baselines:

```sh
bun test --max-concurrency 1 --timeout 20000 ./packages/psychoscript/tests ./tests/conformance -t '[Pp]sychoscript'
PTC_BASELINE_ONLY=1 bun run smoke
```

## Development API

Each entry point exports a default Cordis `PtcRuntime` provider and a `createRuntime(options)` controller for isolated tests. Follow the [AOT fixture](tests/aot/probe.ts) for scoped registration or the [shared tests](tests/conformance/) for direct calls. Use `resolve()` before `run()`, reuse the same owner object only for related calls, and release it at the end. See the [report](docs/CONFORMANCE.md) for example code, limitations and build troubleshooting.

## License

[MIT](LICENSE) © 2026 xiehaibin18. Third-party components retain their own licenses.
