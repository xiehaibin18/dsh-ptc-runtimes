# M1–M3 一致性报告

[设计契约](../DESIGN.md#3-两个后端共用的行为契约) · [构建与验证](../README.zh-CN.md#构建与验证)

**结论：** 两个源码提供者可在同一 BSH AOT 宿主中隔离装配，能通过真实 `run_code` 调用获准工具。M1–M3 基线的类型检查通过；当时五个测试文件共 **67 项通过、0 项失败**，另跑真实 AOT 探针。这里验证的是功能与失败处理，不是性能、操作系统隔离强度或 Swarm 角色配置。

## 复现环境

- macOS arm64，Bun `1.5.0-canary.1+086e1593d`，BSH `0.4.0-alpha.1`（`b6cf05bf2a`），已构建 Web AOT 和 SDK。使用同一份宿主构建，不测试多份独立 SDK 的类身份。
- PS：`psychoscript@0.21.0`；JC：`amaro@2.0.1` 擦除类型，原生引擎锁定 [openai/jillclimb `e5474ac912`](https://github.com/openai/jillclimb/tree/e5474ac9121e949be6c1de8c71cf2e58aa5415dc)。实测 Bazel `9.3.3`、Rust / Cargo `1.101.0`，Cargo 开发构建，不是性能测试二进制。
- [SDK 脚本](../scripts/link-sdk.ts)链接宿主 SDK。除 Cordis、PTC、工具、注册表与 Web 服务外，安装探针还需作用域、预设、插件管理、Agent、策略与配置类型。若提示缺少类型声明，先核对 `BSH_ROOT` 与宿主构建是否匹配。独立 PS 需要真正的 Bun 可执行文件；AOT 中由探针传入 `PTC_BUN`，不把宿主二进制当作通用 Bun。

在仓库根目录串行执行：

```sh
bun install --frozen-lockfile --ignore-scripts
bun run sdk
bun run build:jc
bun run check
bun run test
bun run smoke
PTC_BASELINE_ONLY=1 bun run smoke
```

[JC 构建脚本](../scripts/build-jc.ts)在 `.local/jillclimb` 首次取回固定提交，已有检出必须干净且版本一致。Bazel 单任务导出 `//:cargo_workspace`，再用 `cargo build --locked -j1`，不能直接把原始源码当 Cargo 工作区。本次上游 Unicode 数据下载出现 503，实际使用本地 `JC_DOWNLOADER_CONFIG` 镜像规则和 `.local/distdir` 中同一 CLDR 提交 `11299982335beb974c1c63c45265184e759c0f41` 的文件，经原有校验后完成构建；也可用 `JC_DISTDIR` 指向预取目录。镜像配置、缓存、工具链和二进制均不进入 Git。普通网络下无需设置镜像；本次未验证完全无缓存的默认网络路径。上游 Rust 弃用和 Darwin 链接器对齐警告未阻止构建。

## M1：真实宿主与两个对照组

[启动器](../scripts/aot-smoke.ts)使用临时 `HOME`、`DSH_HOME`、回环随机端口和只读设置，检查匿名请求为 401、认证成功、磁盘插件加载记录及进程退出，结束后移除临时目录。只在该宿主内注册[探针](../tests/aot/probe.ts)，不需要真实模型、用户文件或日常配置。

| 路径 | 实际检查 |
| --- | --- |
| 工具直调 | `NativeToolRegistry` 经 `executeToolBatch` 和 `ToolExecutionPipeline` 调用假工具 `lookup({id: 21})`，得到 42；注销后不可查。没有 REPL，不计为通过跨轮测试，也不等于启动了 Swarm 角色。 |
| 原生 Bun PTC | 真实 `PtcToolRegistry` 调用 `run_code`，返回日志 42。另查到子进程 PID 不同且可执行文件与宿主相同；隔离提供者卸载后仍可读回原生保留值 42。 |
| PS、JC | 分别在 `ctx.isolate("ptcRuntime")` 中注册提供者和显式注入的消费者。两者都返回 42，脚本读不到 `process` 或 `Bun`。空闲回收再释放时，每个所有者仅收到一次 `ptc-runtime/state-lost`。 |
| 三条 PTC 路径 | SDK 先有 `lookup`；`tools/pre-execute` 拒绝时收到带成员名和原因的 `ToolCallError`，工具执行次数不增长。注销后 SDK 和脚本里同时消失。另用服务接口检查 `PtcRuntime`、`PtcRuntimeError`、`PtcImage`、`PtcInspectableValue` 的识别和传递。 |

策略拒绝经过真实执行管道，不是让假工具自行抛错代替审批。没有测试交互式人工审批、真实提权、CUA 或角色预设。基线模式只跑前两条路径。

## M2–M3：行为与故障矩阵

[共用测试](../tests/conformance/common.test.ts)每个后端 25 项，[跨轮与生命周期](../tests/conformance/retention.test.ts)各 4 项；再加 4 项共享故障注入、2 项 PS 专项和 3 项 JC 专项。

| 契约 | 观察结果 |
| --- | --- |
| 输入与语法 | 支持可擦除 TypeScript、顶层 `await`、`Promise.all`、跨轮声明和末表达式。拒绝顶层 `return`、不可擦除的枚举和模块加载。`resolve()` 先校验请求；不合法的声明、相对目录、未解析的规格和不支持的显式沙箱策略按契约错误处理。 |
| 当前权限 | 工具引用可跨轮保存，但调用时只查当前绑定。替换后走新实现，撤权后失败，旧计数不再增长。不同命名空间的拒绝映射到各自错误类和成员名。 |
| 值与输出 | 参数和完成值拒绝稀疏数组、非有限数、负零、读取器等有损内容，不通过调用读取器来验证。`discardCompletion` 丢弃完成值。输出保持顺序，文本按 UTF-8 边界截断并标记；完成值单独超限为 `output-limit`，不能无损表示为 `invalid-output`。 |
| 特殊值 | 宿主签发的图片可跨轮显示；同形 JSON 不会变成图片。投影对象未变时显示宿主文本，修改嵌套字段后不再复用旧投影。 |
| 环境与初始化 | 同一对象身份才复用环境。并发所有者和无所有者的临时执行彼此隔离；目录改变后重建。初始化器先装绑定、再执行一次，与首轮共享时限、输出上限和 JC 燃料；失败不执行正文。注销会取消活动执行并清理。 |
| 截止时间与取消 | 死循环和等待真实在途工具都能被宿主中断。取消传播给绑定信号，已取消的请求不再启动工具，迟到回复不能进入下一轮。外部已发生的副作用不回滚，不自动重跑。 |
| 回收与故障 | `workerStats()` 统计保留进程。仅回收空闲进程；并发 `release()` 完成清理后才能重建。超时、取消、进程退出和协议错误会丢弃受影响环境。普通脚本异常不等于状态重置。 |

[故障子进程](../tests/fixtures/fault.ts)和[断言](../tests/conformance/fault.test.ts)模拟调用期间退出、坏 JSON、未知帧、错轮次、重复调用、未签发图片和过大消息，分别核对 `worker-exit` / `protocol`、工具计数、状态失效和下一轮恢复。指定不存在的 JC 可执行文件也得到 `worker-exit`，不会改用 Bun 后端。

### 引擎专项与允许差异

- [PS](../packages/psychoscript/tests/trim.test.ts)：显式 `trim: true` 后，至少三个用户绑定被卸载，下一轮发生按需加载。原对象、别名和闭包仍指向同一值，修改后得到 `[true, true, 7]`。显式回收后不恢复。存储是进程内字节缓存，不能推出 RSS 下降，也不能跨重启续跑。PS 拒绝 JC 专用配额。
- [JC](../packages/jillclimb/tests/fuel.test.ts)：初始 20,000、每次补给 25,000、上限 300,000。计算得到 499500，至少补给一次，工具只执行一次；下一轮死循环耗尽额度后总调用数仍为 2。另验 1,000 字节活跃内存上限在工具执行前耗尽；首轮 115,000 Fuel 下单独计算通过、加同等初始化则超限。[调度器](../packages/jillclimb/rust/src/scheduler.rs)继续轮询同一个 Future，计算历史未用余额，不重跑源码。`trim` 在 JC 只触发空闲收集。
- [JC 投影回归](../packages/jillclimb/tests/projection.test.ts)：v0.1.2 在[接收端](../packages/jillclimb/rust/src/wire.rs)复用已解析的帧检查投影；容器深度须小于 96，同层原始值可接受。第 96 层空容器在工具返回时即被拒绝，仍可由程序捕获；超过宿主帧深度限制仍是协议错误。不会把 Rust 的 JSON 映射重新序列化给脚本。
- [投影比较](../packages/jillclimb/rust/src/bootstrap.js)：捕获内建序列化函数，只用于新解析的 JSON。对象、数组原型链有变化或存在 `toJSON` 时使用原有严格快照，不执行读取器。首次展示前经别名修改、跨轮修改、恢复原值、嵌套访问器及有损宿主值均有回归。工具参数、完成值及展示当前对象始终严格验证。
- 两者声明 `repl` 而不是 `scoped-repl`。修改旧 `let` 后，变量与闭包都读到 7；已完成的声明可能在抛错后保留。旧 `const` 不能重新赋值，区别于原生复制语义的 `[2, 1]` 对照。复用同一 `const` 名称的实测用例中，PS 允许覆盖、JC 报语法错误。建议每轮使用新名称。
- 没有任何可推进来源的待决 Promise 在 PS 中可能提前报死锁异常；JC 在有时限时等到截止。不要依赖这一差异做定时。各引擎的对象显示、错误文本和栈也不逐字一致。

### 限制与使用方式

[宿主控制器](../packages/shared/src/runtime.ts)默认 30 秒，默认最大 120 秒；服务调用者显式传 `null` 才关闭墙钟截止时间。默认输出与完成值各 256 KiB，[消息通道](../packages/shared/src/process.ts)默认单帧 8 MiB，每次执行帧最多 4,096 次调用、64 个在途，每个进程最多 1,024 个图片句柄。JC 裸运行时默认每批 100,000、每轮最多 10,000,000 Fuel；[v0.1.1 插件预设](FUEL.md)将每轮上限设为 100,000,000；引擎预算不计外部工具进程的 CPU 或 RSS。

`cwd` 是宿主的逻辑目录和失效边界，不把项目目录作为脚本文件系统开放。进程分离、最小环境和白名单不构成操作系统沙箱。提供者不声明 `sandboxMode`，不接受显式 `sandboxPolicy`；实际工具仍由宿主授权。不得据此绕过需要操作系统隔离的部署策略。

最小示例（在仓库根目录用 Bun 执行；验证 JC 时替换导入路径中的 `psychoscript` 为 `jillclimb`）：

```ts
import { createRuntime } from "./packages/psychoscript/src/index.ts";

const runtime = createRuntime();
const stateOwner = {};
const bindings = [{ global: "tools", functions: { answer: async () => 42 } }];
const run = (program: string) => runtime.run(runtime.resolve({ stateOwner, bindings, program }));
try {
  const first = await run("const n: number = await tools.answer({}); inspect(n);");
  if (first.error) throw Error(first.error.message);
  const next = await run("n + 1");
  if (next.error) throw Error(next.error.message);
  console.log(first.output, next.value); // Text 42, then 43.
} finally {
  await runtime.release(stateOwner);
  await runtime.dispose();
}
```

本报告记录 M1–M3 的源码验证。后续本地包、预设、隔离安装与真实 Agent 验证见[交接说明](BUNDLE.md)；模拟成本见[基准报告](BENCHMARKS.md)。
