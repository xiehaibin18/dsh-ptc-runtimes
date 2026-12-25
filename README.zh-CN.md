# dsh-ptc-runtimes

[English](README.md) | 简体中文 · [设计与开发计划](DESIGN.md) · [一致性报告](docs/CONFORMANCE.md) · [安装与交接](docs/BUNDLE.md) · [性能实测](docs/BENCHMARKS.md)

面向 BeepSeek Harness（BSH）的两个可选程序化工具调用（PTC）后端。**本地安装包已在 macOS arm64、BSH Web 0.4.0-alpha.1 上通过隔离安装与卸载验证。** 提供精简的 `ptc-psychoscript`、`ptc-jillclimb` 预设，不改变原生 `ptc` 或 Swarm 的默认选择。

| 后端 | 工作进程和控制项 |
| --- | --- |
| [Psychoscript](packages/psychoscript/src/index.ts) | Bun 子进程运行 Psychoscript 0.21.0 持久会话。开启 `trim: true` 后，将可卸载的绑定转存到同一进程的内存中。 |
| [jillclimb](packages/jillclimb/src/index.ts) | Rust 子进程持有独立 Realm。用 `fuel`、`refill`、`maxFuel` 和 `memoryBytes` 控制脚本计算与引擎活跃内存。 |

均支持可擦除的 TypeScript、顶层 `await`、`inspect()` 和当轮授权的工具。每个保留状态的所有者有独立进程。不提供 Node/Bun API、模块加载或操作系统级沙箱，不会在失败后自动换后端重跑。[合成负载](docs/BENCHMARKS.md#环境与复现)只比较执行路径，不代表真实模型的任务质量、费用或总耗时。

## 使用本地包

用目标配置的插件管理器添加 `dist/dsh-ptc-runtimes-0.1.2-darwin-arm64.tgz` 的绝对路径，而不是源码目录。需要 pnpm；PS 需独立 Bun 1.5（`PTC_BUN` 可覆盖），JC 已含原生程序，无需本机编译。仅限可信的本机开发包，未公证。结束相关会话后可禁用或移除。

**v0.1.2**：`ptc-jillclimb` 减少接收工具投影时的重复深拷贝，保留每次调用 1 亿 Fuel 和原有修改检测。完整读文件时按实际末行续读，直到 `totalLines`；旧配置中的显式覆盖仍优先。见[分页与投影实测](docs/FUEL.md)。

本地预设已通过真实 Agent 的最小工具白名单测试。外部使用者应通过 `agentPresets.serviceFor(agent, "ptcRuntime")` 取得隔离提供者，不能直接释放宿主服务。

**[v0.1.2 继续冻结](DESIGN.md#63-冻结基线与角色试验)。** [P7](docs/BENCHMARKS.md#p7) 和 [Stage D](docs/BENCHMARKS.md#stage-d) 已完成，本机日常 BSH Web 已启用该包。Swarm 仍默认无工具用 `none`、有工具用 `direct`。批量审阅可显式选 `jillclimb`，不建议整条协作链统一切换。见[选型依据](DESIGN.md#64-联合验收与角色选择)。

## 构建与验证

使用 Bun 1.5 和[已构建的 BSH](DESIGN.md#7-参考基线与待决事项)。默认查找同级 `../beepseek-harness`，也可以将 `BSH_ROOT` 设为绝对路径。在本仓库根目录执行。SDK 步骤只将宿主已构建的包链接到本地 `node_modules`，不在宿主仓库中构建或安装。

```sh
bun install --frozen-lockfile --ignore-scripts
bun run sdk
```

验证两个后端还需要 Git、Bazel 9.3.3（或用 `BAZEL` 指定可执行文件）、带 Cargo 的 Rust 工具链和系统链接器。首次构建会拉取[固定的上游提交](scripts/build-jc.ts)，在 `.local/` 生成官方 Cargo 工作区，再按锁文件编译。请预留下载时间与磁盘空间，依次执行：

```sh
bun run build:jc
bun run check
bun run test
bun run smoke
```

冒烟测试使用匹配版本的 BSH `apps/cli/lib/dsh-web-aot`，可用 `BSH_AOT` 指定其他绝对路径。它启动需要认证的本机临时宿主，验证直调工具、原生 PTC 和两个隔离提供者。不需要模型凭证。

以下构建步骤用于独立开发副本（pnpm 和 Node 需在 PATH 中）。`pack:bundle` 会覆盖同版本的归档；不要覆盖冻结包。最后三条是可选基准，空闲实验约需十分钟。

```sh
bun run build:release
bun run pack:bundle
bun run smoke:bundle
bun run bench:fuel
bun run bench
bun run bench --idle
```

如果**不装 Rust**，链接 SDK 后可以只跑 Psychoscript 测试；有 AOT 二进制时还可单独验证两个宿主对照组：

```sh
bun test --max-concurrency 1 --timeout 20000 ./packages/psychoscript/tests ./tests/conformance -t '[Pp]sychoscript'
PTC_BASELINE_ONLY=1 bun run smoke
```

## 开发接口

两个入口均默认导出 Cordis `PtcRuntime` 提供者，并提供 `createRuntime(options)` 供独立测试。隔离注册见 [AOT 探针](tests/aot/probe.ts)，直接调用见[共用测试](tests/conformance/)。先 `resolve()` 再 `run()`；仅在需要保留状态时复用同一所有者对象，用完后释放。[一致性报告](docs/CONFORMANCE.md)包含最小示例、语义差异和构建排错说明。

## 许可证

[MIT](LICENSE) © 2026 xiehaibin18。第三方组件遵循各自的许可证。
