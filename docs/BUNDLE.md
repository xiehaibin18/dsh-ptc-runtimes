# M4-A～F：安装、配置与 Swarm 交接

**交付范围：** 一个本机开发发行包，带两个独立的精简预设。安装不替换原生 `ptc`，不接管 Swarm 角色。下文记录无模型验收；另见 [P7](BENCHMARKS.md#p7)、[Stage D](BENCHMARKS.md#stage-d) 及[日常 Web 配置启用记录](../DESIGN.md#64-联合验收与角色选择)。

## 安装与回退

实测宿主为 macOS arm64、BSH Web `0.4.0-alpha.1`（`b6cf05bf2a`、`bun-aot`）。使用 BSH 的插件管理器和可执行的 pnpm，PS 另需独立 Bun 1.5。JC 使用内置的本机 release 二进制；使用者无需 Cargo 或 Bazel。

复核 [v0.1.2 冻结归档](../DESIGN.md#63-冻结基线与角色试验)时，在临时配置安装前核对大小与 SHA-256，安装后再核对原生程序摘要、实际预设和有效预算。身份不符时停止，不用同名重建包替换。

1. 按 [README](../README.zh-CN.md#构建与验证) 从可信源码构建，或使用同一平台上的可信本地安装包。安装对象是 `dist/dsh-ptc-runtimes-0.1.2-darwin-arm64.tgz`，**不是**仓库根目录或 `packages/bundle` 源码目录。后者不包含编译产物。
2. 在目标配置的插件管理器添加本地包，向 `installBundle` 提供压缩包的绝对路径。若界面只接受目录，先解压到持久目录，选择内部含有清单的 `package/`，不要移动已链接的目录。保留安装源供以后恢复。安装属于整个目标配置，不是仅对当前会话生效。
3. 按管理器提示重启宿主。新会话选择 **PTC · Psychoscript** 或 **PTC · jillclimb**。任一预设出现 `broken` 时先查诊断，不要尝试以不同权限重跑。AOT 宿主的可执行文件不是通用 Bun；如宿主找不到 Bun，请在启动宿主前设置 `PTC_BUN` 为真实 Bun 的绝对路径。
4. 回退时先停止使用新后端的任务并结束相关会话，切回原有预设，再禁用 `dsh-ptc-runtimes`。禁用保留安装记录，重启后确认两个新预设均已消失、原生 `ptc` 仍可用。需要时再启用，或移除整个包。原有 Agent 可能保留旧版本的作用域直至结束；不迁移内存状态。

本地包内含 MIT 项目许可、第三方 `notices/`、Psychoscript 及 Acorn、Amaro 及 SWC 的许可、上游 jillclimb 的 LICENSE / NOTICE、Unicode 和 Rust 依赖声明。原生程序通过本地 ad-hoc 签名校验，未做 Developer ID 签名或公证。对外分发前另行确认平台、来源、签名和第三方条款。

## 配置

配置位于[预设声明](../packages/bundle/cordis.patch.yml)中各自的 `ptc-engine` 组 → `runtime-psychoscript` / `runtime-jillclimb` 行。通过目标配置的预设编辑能力保存覆盖，或在源码修改声明后重新打包；不要编辑已安装的编译文件。每个预设版本共享提供者，不同 Agent 以对象身份分别持有进程。注册时不启动工作进程。

| 键 | 默认值 | 含义 |
| --- | ---: | --- |
| `timeoutMs` / `maxTimeoutMs` | 30000 / 120000 | 毫秒。包括脚本和工具等待；默认值不得大于上限。 |
| `maxOutputBytes` | 262144 | 文本输出与完成值分别计量。 |
| `maxMessageBytes` | 8388608 | JSON 消息帧上限；不得超过 64 MiB，需为输出及封装保留空间。 |
| `trim` | `false` | PS：成功执行后将可转存绑定交给进程内存储。JC：请求空闲内存收集。均非跨进程持久化。 |
| `fuel` / `refill` / `maxFuel` | 100000 / 100000 / 100000000 | 仅 JC。按需授信，补给不得突破总量；首次初始化消耗计入首轮。 |
| `memoryBytes` | 67108864 | 仅 JC。限制引擎活跃内存，非整个进程或工具进程的 RSS 上限。 |

[配置校验](../packages/bundle/src/config.ts)要求计数为正安全整数。输入来自宿主预设而非脚本。不能通过这些选项指定任意执行程序或回调。进程隔离不是操作系统沙箱；工具授权、审批和文件策略仍由 BSH 执行。

v0.1.2 沿用 v0.1.1 的预设上限，优化 JC 入站投影并增加分页指引。升级后先检查实际选中的预设和配置覆盖，旧的显式 `maxFuel: 10000000` 仍会生效。新建会话验证，不复用旧版预设实例。需要较紧的资源约束时可显式设为 50000000，或恢复旧值。参考[计量与取舍](FUEL.md)。

## Swarm 接口与释放语义

本组件不读取 Swarm 源码，不依赖另一个插件存在。只注册下面两项通用 ID，已按轻量用途提供文件、搜索、命令和网页工具，不包含桌面、交互或子 Agent 工具。它不自行允许工具，也不覆盖 `swarm-*` 优先项。

| `runtime` | 按给定顺序查找 | 本包提供 |
| --- | --- | --- |
| 未指定 | 无工具时 `none`，有工具时 `direct` | 无 |
| `none` | 无工具，不挂载预设 | 无 |
| `direct` | `swarm-native` | 无 |
| `bun` | `swarm-ptc-bun` → `ptc` | 无 |
| `psychoscript` | `swarm-ptc-psychoscript` → `ptc-psychoscript` | 第二项 |
| `jillclimb` | `swarm-ptc-jillclimb` → `ptc-jillclimb` | 第二项 |

候选查找只在任务启动前发生。显式选择的实现不可用或损坏时，Swarm 应在运行前报告 `503 runtime_unavailable`，不可改跑原生引擎。`run_code` 是模型入口而不是脚本白名单；按实际注册项收窄 `tools.*`，保留 `tools:ptc-only` 和 `tools:sdk`。

### 为什么还要检查 Agent 本级工具

在本版 BSH 中，`tools.restrict({ allow })` 过滤继承的注册项，不过滤 Agent 本级新注册或引入的工具。实测只允许 `read` 时，未经额外处理的宿主 PTC 注册表仍返回 `cua_run_code` 和 `read`。这是桌面插件额外引入的入口，测试没有执行桌面操作。仅过滤提示词或检查 `bash`、`write` 是否存在均不能证明白名单完整。

两个预设使用[基于宿主 PTC 注册表的过滤器](../packages/bundle/src/registry.ts)。它实时检查 SDK 枚举和按名查询，要求文件、搜索、命令和网页工具既在精简集合内，又是预设和当前 Agent 可见的**同一个定义**。Agent 本级同名替换不生效。唯一额外允许的本级名称为 `structured_output`，用于外部调用方显式注册的结果回调；插件不主动注册它。`allowTools` 不能扩展该预设的工具上限。

这一限制只覆盖本包两个预设。建议 Swarm 在直调和原生 PTC 路径也分别检查最终声明，尤其是宿主启用桌面插件时；不要假定本包会改写其他预设。

### 释放隔离实例

**释放预设绑定的实例，而不是宿主原生实例。** 在此 BSH 版本中，`agentPresets.mount()` 绑定注册作用域，不会替换 Agent 上下文的服务域。两个外部预设都使用 `cordis:group` 把提供者和注册表隔离在一起。直接查询 `agent.ctx.get("ptcRuntime")` 仍得到宿主原生实例。实测先对它调用 `release(agent)` 后，PS 仍有一个空闲进程；对同一 Agent 的预设实例执行释放后变为零，JC 仍为一。另一条路径经 Agent 正常销毁后也归零。

Swarm `f7cd61e` 在挂载后取得并保留相应提供者，销毁时先释放再解绑。下例仅展示选择原则，`unavailable()` 表示现有 503 错误分支：

```ts
// After mounting, while the Agent is still bound to the preset revision.
const scoped = agentPresets.serviceFor(agent, "ptcRuntime");
const runtime = scoped ?? (kind === "bun" ? agent.ctx.get("ptcRuntime") : undefined);
if (!runtime) throw unavailable();
// Retain this reference on the run and release it before unbinding.
await runtime.release(agent);
```

不要给 PS / JC 兜底查询原生服务。`ptc-runtime/state-lost` 也可来自正常释放。并发测量需匹配运行时及所有者，在 `dispose` 前后分别取数；身份不符的事件应单列。见 [Stage D 遥测核查](BENCHMARKS.md#独立核查与限制)。正常回收结果不替代取消与异常路径测试。

## 可复验的隔离验收

```sh
bun run smoke:bundle
```

[启动器](../scripts/aot-host.ts)创建独立临时 HOME、DSH_HOME 和工作目录，使用启用认证的回环端口。每个阶段都重新启动同一临时配置的 AOT 宿主。[安装测试](../tests/aot/bundle.ts)只在这个环境里调用真实 `pluginManager`，不手工伪造已安装状态。

| 检查点 | 断言 |
| --- | --- |
| 安装 | 从 `.tgz` 安装并启用；下次启动查到已安装状态、图标、标题、描述和 README。 |
| 缺失依赖 | 单独一次启动提供不存在的 Bun 路径。PS 为 `broken` 且挂载被拒绝；JC 和原生预设仍可用。 |
| 共存 | 原生变量和两个实际 Agent 的变量互不覆盖。模型唯一入口为 `run_code`，只放行 `read` 时 SDK 精确等于 `["read"]`，脚本能读回临时文件；`bash`、`write`、`cua`、`cua_run_code` 和 `process` 均不可见。 |
| 动态权限 | 伪造本级 `write` 仍不可见；本级 `structured_output` 可调用，撤销后不可见。额外施加空白名单后 SDK 为空、脚本读不到 `read`。 |
| JC 预算 | 核对安装版本和模型可见的分片、按末行续读指引。真实读取 24 个 TS 文件、4 份多行 JSON、6 个 TS 文件；另测八页完整聚合与四页预览，各一次调用，原变量仍在。详见[计量说明](FUEL.md)。 |
| 回收 | 检查上述宿主查询反例、显式释放、Agent 销毁和原生变量连续性。 |
| 禁用与重新启用 | 禁用后包仍安装但两个预设消失，重新启用后恢复。 |
| 卸载 | 移除后再次启动，包不再安装，两个预设消失，原生 `ptc` 正常。 |

v0.1.2 发行时已通过优化构建。2026-12-26 归档前再次串行验证：类型检查、七个文件 78 项测试（568 个断言）、源码 AOT 探针和原安装包六阶段验收均通过；未重建或替换冻结归档。验收覆盖插件管理服务返回的元数据，未检查 GUI 实际图标渲染。没有依赖实时模型凭证。引擎本身的权限撤销、输出和故障测试见[一致性报告](CONFORMANCE.md)；独立成本见[基准报告](BENCHMARKS.md)。
