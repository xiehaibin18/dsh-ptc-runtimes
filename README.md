# dsh-ptc-runtimes

English | [简体中文](README.zh-CN.md) · [Design and roadmap (中文)](DESIGN.md)

**Design only.** This Bun workspace reserves two optional Programmatic Tool Calling (PTC) providers for BeepSeek Harness (BSH). It contains no runnable provider, Rust binary or installable plugin. The existing Bun provider stays in BSH.

| Workspace | Planned responsibility |
| --- | --- |
| [Psychoscript](packages/psychoscript/) | Keep session state and unload cold values between calls. |
| [jillclimb](packages/jillclimb/) | Meter guest computation and live memory through a native Rust worker. |
| [Bundle](packages/bundle/) | Compose the selected providers without replacing the host default. |

The proposed first target is BSH on macOS arm64 with Bun AOT. Direct tool calls and native Bun PTC are separate baselines. No performance improvement or compatibility with other DSH deployments has been established.

## Inspect the scaffold

With Bun 1.5, list the local workspaces from the repository root:

```sh
bun pm ls
```

[Conformance tests](tests/conformance/) and [benchmarks](benchmarks/) are reserved directories, not test suites yet. There is no build or install step for a runtime.

## License

[MIT](LICENSE) © 2026 xiehaibin18.
