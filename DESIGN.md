# dsh-ptc-runtimes：可选 PTC 后端设计与开发计划

状态：**v0.1.2 继续冻结 · P7 与 Stage D 联合验收完成，已在本机日常 Web 配置启用**　|　设计基线：2026-12-25　|　已测：macOS arm64、BSH Web、Bun AOT

[源码契约](docs/CONFORMANCE.md)、[本地安装与 Swarm 接口](docs/BUNDLE.md)、[真实模型与独立基准](docs/BENCHMARKS.md)分别记录。参见[冻结归档](#63-冻结基线与角色试验)和[角色选择结论](#64-联合验收与角色选择)。

## 1. 要解决的问题

Swarm 的一次任务可能只要读一份文件，也可能需要在几十份工具结果之间筛选、聚合和等待。前者不必启动 JavaScript 环境，后者可能用一段程序减少模型往返。需要验证的是：**在相同权限和完成质量下，为哪一类任务启用哪一种执行方式，能降低整批任务的时间或内存成本？**

先做三项决定：

1. **保留现有路径。** 直调工具仍然是选项。BSH 原生 PTC 继续负责需要宿主模块和原生对象的场景。不复制、不 fork `dsh-ptc-runtime-node`。
2. **只对齐必要行为。** 两个新后端共同支持受限的 TypeScript 工具编排；不模拟完整 Node/Bun 环境。权限、取消、状态归属和副作用是不可放宽的约束。
3. **按角色预选，不按失败重试。** 在生成 SDK 之前决定执行方式。遇到不支持的能力明确报错，不把同一段代码交给更宽松的后端重跑。

### 1.1 不要把两种 “Native” 混为一谈

| 路径 | 模型如何工作 | 适合的任务 | 当前状态 |
| --- | --- | --- | --- |
| 无工具 | 只根据输入推理 | 摘要、分类 | 不需要 PTC |
| Swarm 直调 `swarm-native` | 模型直接调用获准工具 | 一两次独立读取、简单查询 | 现有 Swarm 对照组，无 PTC 子进程 |
| BSH 原生 PTC | `run_code` → Bun / JavaScriptCore | 需要可解析且获准的模块、原生 Bridge 或专用库 | 现有 PTC 对照组，按需启动工作进程 |
| Psychoscript（PS） | `run_code` → Bun 子进程中的解释器 | 长寿命编排、反复使用大对象、等待型任务 | 已测；热聚合较快，默认进程内存不低 |
| jillclimb（JC） | `run_code` → Rust 子进程中的 Realm | 批量读写编排、计算量需要限额的 Worker / Reviewer | 已测；子进程较小，首次使用和 JSON 成本需注意 |

例如，审阅单文件可以直接调用读取工具；批量读取并聚合 50 份结果才值得对照 JC。若要点击原生窗口，给获准角色配置原生 PTC 或独立的 `cua_run_code`，不要为了少数 CU 操作向所有工作者开放 `import()`。这些是实验分组，不是新的默认值。

## 2. 代码与部署边界

一个 Git 仓库、一个 Bun 工作区、两个新增实现、一个可选组合包。宿主继续持有现有 PTC 契约、工具注册表和审批链。

| 路径 | 负责 | 不负责 |
| --- | --- | --- |
| `packages/psychoscript/` | `dsh-ptc-runtime-psychoscript`；会话、值桥接、冷数据管理 | Rust 版 PS 或完整 Node 兼容 |
| `packages/jillclimb/` | `dsh-ptc-runtime-jillclimb`；`src/` 负责宿主适配，`rust/` 实现原生 Worker | 决定 Agent 权限或外部命令配额 |
| `packages/shared/src/` | 服务适配、参数与值校验、子进程协议、所有者和释放管理 | 引擎执行逻辑、宿主审批决策 |
| `packages/bundle/` | `dsh-ptc-runtimes`；提供可选预设和装配入口 | 全局替换已有后端或把两个引擎强制加载到宿主 |
| `tests/conformance/` | 相同的假工具、输入、观测结果和差异清单 | 覆盖整个 ECMAScript 规范 |
| `benchmarks/` | 可复现的工作负载和测量说明 | 签入真实会话、快照和本机测量产物 |
| `docs/` | 后续验证记录和改变决策的依据 | 重复维护本设计的副本 |

两个私有提供者包均导出 `src/index.ts`，复用 BSH 的 `PtcRuntime`，共用逻辑以源码形式引用，不复制 SDK。组合包声明 `dsh.bundle`，只使用打包产物安装，链接的宿主 SDK 不随包分发。只有当跨 Agent 调度、池化或统一诊断不能由预设和 Swarm 承担时，才考虑独立 Manager。

### 2.1 装配顺序

下图上半部分由 Swarm 负责，已通过隔离宿主中的真实只读任务验证。下半部分以真实 AOT 执行和分层授权验证。

```text
Swarm role + host policy
  ├─ no tools        → model only
  ├─ direct tools    → native tool registry
  └─ PTC preset      → isolated provider + PTC registry → SDK → run_code
                         ├─ Bun / JSC   (existing)
                         ├─ PS session  (verified in probe)
                         └─ JC realm    (verified in probe)

Guest tools.* → current host bindings → authorization / approval → actual tool
```

- `ctx.ptcRuntime` 在一个服务作用域内只有一个实现。不同后端使用隔离的 Cordis 上下文，提供者和消费者在同一个隔离域内；或由可用的 `PtcToolRegistry` 显式绑定固定实例。不要在同一作用域叠加多个根注册表。
- 预设可能被多个 Agent 共享。可以共享提供者，不可共享不同所有者的变量、函数句柄、授权和快照。由宿主在装配时选定后端，SDK、执行说明、超时参数和实际执行必须来自同一实例。
- Swarm 负责候选解析、模型提示与工具白名单。本包提供 `ptc-psychoscript` 和 `ptc-jillclimb`，原生 `ptc` 和 `swarm-native` 由各自宿主或插件提供。Agent 必须通过 `agentPresets.serviceFor` 读取组内实现；挂载仅更改注册作用域，普通服务查询仍指向宿主。
- 本版 BSH 的 `tools.restrict` 不限制 Agent 本级工具。两个预设在宿主 `PtcToolRegistry` 的注册源上同时收紧枚举和按名查询，防止额外桌面入口或同名替换绕过白名单。仅为调用方显式注册的 `structured_output` 保留本级结果通道，详见[权限与释放实测](docs/BUNDLE.md)。
- 显式选择的后端不可用时，在运行前拒绝并说明原因。用户可以另开原生会话；不迁移活动闭包，不自动重放。专用 CU 入口与通用入口只交换经批准的数据，不共享原生对象。

### 2.2 首个阻断性验证：外部插件能否在 AOT 中正确装配

设计基线中 BSH 的 `AOT_THIN_WORKSPACE_EXTERNALS` 没有列出 `@deepseek-ai/dsh-ptc-runtime` 或 `@deepseek-ai/dsh-tool-registry-ptc`。宿主内部的 CU 隔离实例是可借鉴的设计，但不能据此断言磁盘插件也能直接加载同一组运行时类。

**M1 结果：** 在同一份已构建 BSH 和链接的 SDK 上，磁盘插件通过 `ctx.isolate("ptcRuntime")` 与显式注入的消费者装配成功。实际 AOT 进程验证了原生服务、图片、投影、错误类型、SDK、权限拒绝和子进程；卸载两个扩展后仍能读取原生变量。无需修改宿主导出。这不是对多份物理 SDK、任意版本宿主或声明式角色预设的兼容承诺。

## 3. 两个后端共用的行为契约

目标是让普通的工具编排代码可移植，而不是要求每个后端都能运行旧脚本。先用 `tools.read`、`tools.glob` 等假工具验证边界，不对真实文件做写入测试。

### 3.1 程序与工具

| 项目 | 首版目标与验收条件 |
| --- | --- |
| 语言与模式 | 对外声明 `typescript`，支持可擦除类型、顶层 `await`、`Promise.all`、顶层声明和末表达式。首选 `repl`；不支持顶层 `return`。未满足原生复制语义前不宣称 `scoped-repl`。 |
| 工具入口 | 保留 `run_code` 的 `code`、`description` 及支持的超时选项。通过 `executionInstructions` 说明状态、语法和模块限制，不让模型猜引擎。 |
| 值与输出 | 工具参数必须是无损 JSON。区分普通结果、宿主签发的图片和可检查投影。`inspect()` 保持同通道顺序及截断标记；不能静默把不可表示的值变成 `null`。 |
| 返回与错误 | `run_code` 请求丢弃完成值时不做额外 JSON 校验；其他调用者按契约校验。工具拒绝映射到当前命名空间的错误类型和成员名，如 `ToolCallError.toolName`。 |
| 权限 | 每次执行重新绑定工具、当前目录、策略和取消信号。工具仍经过原宿主审批链。无隐式文件、网络、进程、任意模块加载或 CUA Bridge。两种新引擎均不向脚本公开 Node/Bun 全局对象。 |
| 进程 | 首版用独立子进程和受控 IPC。约束消息大小、并发及调用归属。超时、终止或释放后撤回调用能力，忽略迟到响应，不得流入下一轮。 |

`resolve()` 确定目录、时限和可支持的隔离策略；不支持的显式请求不能被忽略。`run()` 通过 `PtcRunResult` 报告程序结果。分清 `exception`、`timeout`（指明耗尽的预算）、`abort`、`worker-exit`、`invalid-output`、`output-limit`、`protocol`、`sandbox-unavailable`。不要把契约误用当作脚本异常，或把审批拒绝当成可重试的引擎故障。

### 3.2 会话和权限是两件事

- `stateOwner` 是当前宿主内的对象身份，不是可持久化的会话 ID。缺省时创建临时环境；提权、嵌套占用等临时执行不得读取原环境。切换工作区或权限边界时按宿主要求释放旧环境。
- 保存的 `const saved = tools.read` 可以保留其调用形式，但下次只能查找**本次**授权的实现。替换工具后应调用新实现；撤销后必须失败，旧实现的调用计数不再增长。
- 若支持初始化器，只接受首次准入前的一次注册。安装绑定后再初始化，预算与首次调用共享；初始化失败则丢弃环境且不执行用户代码。不支持时按服务契约明确拒绝。
- 取消必须能终止死循环，中断绑定信号并停止发起新调用；在途宿主调用由调用方收尾。文件写入和外部进程不随 VM 回滚，不能重新提交。
- `release(owner)` 和显式重置清掉该所有者的环境与缓存。`evictIdleWorkers()` 只回收空闲实例，并按契约报告 `ptc-runtime/state-lost`；不能把显式回收偷偷改成可恢复休眠。`workerStats()` 如实报告工作进程，另计逻辑会话数。

**兼容性分级。** 权限、工具输出、状态隔离、取消和不重复执行是发布门槛。声明重用、失败前已完成声明、旧闭包行为需要记录差异。例如原生 `scoped-repl` 第一轮声明 `const limit = 1; const readLimit = () => limit`，第二轮执行 `limit = 2; [limit, readLimit()]` 得到 `[2, 1]`。这是原生对照，不要求新引擎通过重写语言来模拟；若不同，必须在测试和面向模型的说明中明确。

## 4. 各自发挥什么能力

### 4.1 Psychoscript：减少闲置状态的驻留成本

使用 npm TypeScript 版，在独立 Bun 子进程内创建实验性 Session。显式启用 `trim` 后，在成功的执行之间卸载可转存的绑定，按需恢复。已验证别名和闭包；存储仍在同一进程内，不等于空闲 Session 快照。旧引用不能因卸载而取得额外权限。

- 先只允许同一宿主生命周期、同一所有者内的透明缓存。将引擎构建版本、会话归属和策略关联到缓存；版本不符、授权不符或损坏时放弃恢复并报告状态丢失。不得复活已重置环境。
- TS 版没有与 JC 对等的 Fuel 和独立活跃堆预算。解释器超时不替代进程外截止时间。每个 Agent 一个 Bun 进程再加解释器可能更耗内存，必须测全进程成本。
- 在等待中保存程序属于后续研究。普通 Promise 和审批不是持久任务。只有明确幂等的操作，或具有持久任务 ID、去重、`start/wait/cancel` 协议的操作，才可评估恢复。写文件、执行 Shell 默认不可重放。

### 4.2 jillclimb：限制脚本计算并给调度器留出控制权

宿主用 `amaro` 的 strip-only 模式擦除类型，由原生 Rust Worker 持有 Realm。已验证编译、异步宿主回调、Promise、错误和取消。构建使用固定提交的 Bazel 官方导出和 Cargo 锁文件；只有使用 JC 才需要其可执行文件，PS 和 BSH 不依赖 Rust 工具链。

- 宿主设置初始 Fuel、补给上限和活跃内存预算，脚本不直接决定配额。Fuel 按 Realm 累计；每轮记录起点、已发未用余额和新增额度。验证旧余额不会突破本轮上限，不能只在结束后测差值。
- [v0.1.1 预算校准](docs/FUEL.md)：多行读工具结果在解析前就会消耗大量 Fuel。JC 插件预设提高到每次一亿，保留每次十万的初始额度和补给、原超时以及底层默认上限。按片累计，跨调用拆分而非超限后重放。
- [v0.1.2 入站投影](docs/FUEL.md)：仅可信且刚解析的 JSON 在原型安全时直接序列化，保留接收时比较基准。原型钩子回退严格快照，深度 96 的容器仍在工具返回时拒绝。未采用延迟创建快照，避免首次展示转移成本；也不改变 `read` 结构、Fuel 上限或展示语义。
- 余额不足时，在同一活动任务上补给并继续，不从头执行。硬上限耗尽时结束并指出预算；等待补给期间仍响应取消和截止时间。Fuel 是协作式计量，不等同于 CPU 毫秒或操作系统抢占。
- 空闲 Realm 才进入快照验证。活动 Future 续跑与跨进程恢复是两种能力，不能互相替代。快照恢复不能重置历史消耗。
- 引擎内存不是进程 RSS，Fuel 不覆盖 `tools.bash` 派生的编译进程或远程请求。Swarm 的重型工具限流、宿主审批和进程树清理仍需保留。

### 4.3 明确延后

不在第一阶段实现跨重启续跑、自动切换引擎、跨引擎状态迁移、全局调度器、跨权限域共享进程、完整 Node 兼容或四种程序模式。现有结果没有通用 `suspended` 分支。若要在重启后重新交付结果，需要单独设计会话事件、持久任务 ID、审批复核、取消、分叉与重置、版本迁移和快照清理；不能靠 VM 字节替代会话记录。

## 5. 开发计划与退出条件

M0–M3 见[一致性报告](docs/CONFORMANCE.md)。M4-A～F 验证本地包、预设与装配，M5-A/B 记录独立执行与多所有者成本。Stage C 的 P7 完成定向复测，Stage D 完成真实仓库角色与协作对照，决定保留现有默认值。下表保留原阶段的退出条件。

| 阶段 | 交付物 | 进入下一阶段前必须看到的证据 |
| --- | --- | --- |
| M0 · 初始骨架 | 工作区、文档、目录占位 | 三个本地包能被 Bun 识别；没有引擎、可执行入口或宿主变更。 |
| M1 · 接入验证 | AOT 装配探针、假工具、原生基准 | 在隔离测试宿主里验证服务身份、SDK、权限、图片/错误传递和进程启动；分别跑通直调与原生 PTC 基线。若被宿主导出阻断，先暂停并确定最小依赖。 |
| M2 · 两个独立原型 | 先验证 JC 的 Rust 构建与 Fuel，再验证 PS 会话和冷变量 | 用相同输入完成一次读、一次并发聚合、一次跨轮引用和一次取消。JC 补给不重复回调，PS 卸载后读取保持引用关系。任一后端失败可单独停下。 |
| M3 · 可选提供者 | 各自的工具桥接、生命周期、诊断和一致性报告 | 第 3 节强制行为逐项通过，差异有说明。模拟 Worker 退出、协议错误和超限时不串会话、不误报成功。 |
| M4 · Swarm 试用 | 可选 Bundle、角色预设、最小安装与回退说明 | 一个宿主中直调、原生 PTC、PS、JC 可按角色同时工作；未选择的角色不变，禁用扩展后仍能使用原有预设。不改默认值。 |
| M5 · 验证与取舍 | 可复现基准与角色决策记录 | 以相同任务比较完成质量、成本和故障影响。仅给有证据受益的角色推荐新后端；没有收益则保留原路径。 |
| 后续 · 另行评审 | 小型进程池、Manager 或持久任务协议 | 分别明确收益、隔离失效影响和恢复契约。计量或休眠有效不代表需要全部引入。 |

**以下为 M0 时的估算，用于排序，不是上线承诺。** 按一名熟悉 BSH、TS、Rust 的开发者配合编程助手、先支持 macOS arm64 估算。每列是该后端从零开始的累计人力，不逐行相加。

| 独立后端范围 | PS | JC |
| --- | --- | --- |
| 最小引擎与工具桥接原型 | 1–3 人日 | 4–7 人日 |
| 可试用的受限 Worker | 1–2 人周 | 2–4 人周 |
| 隔离、测试与单平台打包 | 2–3 人周 | 4–6 人周 |
| 加入主要特色并验证 | 3–5 人周 | 6–9 人周 |

原估算为共享测试与角色装配另预留 1–2 人周，不含修改宿主契约、跨重启工作流和多平台分发。此表不是实际工时记录。

## 6. 什么结果值得改变默认值

### 6.1 共用测试

已在 `tests/conformance/` 定义了带计数器的假工具和同一组观测结果。区分三类：强制通过、允许且已说明的语言差异、引擎专属。直调路径没有 REPL，不能把不适用项目记为通过。

| 场景 | 必须观测到的结果 |
| --- | --- |
| 同一 Agent 保存工具引用，再替换、撤权 | 下一轮只调用新实现，撤权后拒绝，旧实现计数不增长 |
| 两个 Agent 并发，同名变量；临时提权调用 | 各自只读到自己的值，临时调用不获旧状态，结束不覆盖常驻环境 |
| 计数工具已成功，随后 Fuel 不足或响应延迟 | 补给后计数仍为 1，超时或取消不会自动重试，迟到结果不进入下一轮 |
| 死循环、超大结果、Worker 意外退出 | 宿主仍可响应；区分预算、输出限制与进程退出；下一轮能识别状态是否丢失 |
| 图片、文本、可检查投影、无损 JSON | 顺序和类型正确，修改后的投影不复用旧文本，非法值有明确错误 |
| 休眠、显式回收、重置与所有者结束 | 合法休眠可以恢复；显式清理不能恢复；回收不得打断正在执行的程序 |

### 6.2 基准方案

1. **先固定变量。** 记录机器、系统、宿主和引擎版本、沙箱策略、预算与输入规模。用相同假工具和固定延时隔离引擎开销，再用同一模型和权限跑完整任务。外部工具并发上限保持一致。
2. **分开两个问题。** 直调与 PTC 比任务成功率、模型往返、Token 和总耗时；三种 PTC 再比相同程序的启动与执行成本。只拿 Bun PTC 做对照无法判断是否应让现有 Swarm 工作者使用 PTC。
3. **逐步加压。** 从单 Agent 冷启动、热调用开始，再测 5、10 个；检查内存压力后才考虑 20–30 个。独立测批量 JSON、工具等待、保留数据、空闲 10 分钟和唤醒。先测独立进程，不并发跑编译或多套压测。
4. **记录成本和失败。** 报告样本数、整批耗时、延迟中位数和 P95、成功率、重试次数、进程数、进程树峰值与空闲内存、快照大小和恢复耗时。说明共享内存统计口径；同时观测宿主和 Worker，不能只报 VM 堆。
5. **按角色决策。** 权限越界、重复写入、跨会话泄漏均直接否决。先约定各角色可接受的延迟与资源目标，再看完成质量相当时是否有可重复的改善。若每个 PS 仍需一个 Bun 进程且未省内存，或 JC 的 IPC 抵消了调度收益，保留直调或原生 PTC。

### 6.3 冻结基线与角色试验

**2026-12-25 决策：接受 [Stage C · P7](docs/BENCHMARKS.md#p7) 的功能验收，暂时冻结 v0.1.2。** T2 两次代码审阅、T3 两次日志聚合和 T5 四个并发任务均无工具错误、数据完整且答案正确。T3 的耗尽与漏页在本轮未复现；T5 释放后无残留 Worker。单个并发批次的慢尾和事件归因仍待复核。这足以开始角色试验，不足以更改默认配置。

冻结对象是本机已验收的发行包，而非某个源码提交或同版本的任意重建包。仅限 macOS arm64、BSH Web `0.4.0-alpha.1`。Stage D 仅在隔离配置中测试下列归档。复核时校验版本、原生程序与配置，不覆盖原归档或用同名重建包替代。日常部署另见 §6.4。

| 核对项 | 固定值 |
| --- | --- |
| 归档 | `dist/dsh-ptc-runtimes-0.1.2-darwin-arm64.tgz`，7,375,968 字节 |
| 归档 SHA-256 | `64d46ddcd19395325317bfc52b7a1064dd0cc3ba17c1be5a655771a09eab0620` |
| 包内 `bin/ptc-jillclimb` SHA-256 | `d8416c1ebc298f2509caea78f83bbbac334e14676675eccb4b6a130130cb8399` |
| JC 预设与执行指引 | `ptc-jillclimb`，保留分片和按实际末行续读提示，`trim: false` |
| 每次调用的计算预算 | `fuel: 100000`、`refill: 100000`、`maxFuel: 100000000` |
| 其他限制 | 默认 / 最大超时 30 / 120 秒，引擎活跃内存 64 MiB，输出 256 KiB，消息帧 8 MiB，见[配置](docs/BUNDLE.md#配置) |

冻结期间不再调整执行器、提示、预算或权限。若出现可复现的正确性、隔离或资源回收故障，保留证据并单独评审是否解冻；不原地替换同名包。显式指定的运行时不可用即报告失败，不切换引擎重放。

### 6.4 联合验收与角色选择

**2026-12-26 决策：完成 [Stage D 角色实验](docs/BENCHMARKS.md#stage-d)，v0.1.2 继续冻结。** 没有发现需要修改本包的正确性、隔离或回收缺陷。Swarm 的执行路径按任务解析，不增设按角色自动切换的规则。未显式选择时，无工具用 `none`，有工具用 `direct`。

| 场景 | 选择原则 | 证据与取舍 |
| --- | --- | --- |
| 协调、定位、少量定向检查 | 保留 Lead 自身预设，Worker 走原路径 | 五条链中三个 Worker 全直调最快。Lead 不属于 Worker 运行时开关，切换 Explorer 没有显示稳定的整链收益。 |
| 多文件或四路分片审阅 | 需要批量处理时显式选 `jillclimb` | 两对单路、两对四路都降低了普通输入和总 Token；子进程占用低于 Bun 和 PS，但仍高于直调，四路耗时并非每次都更短。 |
| 独立验证、日志聚合 | 常规核对用 `direct`，跨文件复算可显式选 JC | 仅 Verifier 用 JC 的链总 Token 最少，但比直调慢。P7 的大分片聚合另有直接证据；不由单次链路确定默认值。 |
| 特定模块或长会话 | 保留 `bun`、`psychoscript` 选项 | 是否可导入模块由实际预设与策略决定。PS 短任务的内存代价较高；本轮没有测出长会话的净收益。 |

**证据边界。** 48 个会话中，5 个是 Lead，43 个是 Worker，其中 24 个使用 PTC（16 个 JC）。完成评分不等于全程无错。首轮 Lead 工具污染已排除；重跑中有 3 次 Lead 内部工具错误，Bun 对照有 4 条运行时身份不匹配。详见[独立核查](docs/BENCHMARKS.md#独立核查与限制)。后续优先完善 Swarm 实验记录，不调整 PTC 预算、工具权限或降级行为。

**日常环境。** 实验使用临时配置，之后由 Swarm 侧另行部署。2026-12-26 只读复核本机 BSH Web：插件管理器显示 `dsh-swarm-plugin@0.1.0` 与 `dsh-ptc-runtimes@0.1.2` 均已安装并启用，已安装 JC 原生程序与 §6.3 摘要一致。`swarm.health()` 报告 `none`（无预设）、`direct` → `swarm-native`、`bun` → `swarm-ptc-bun`、`psychoscript` → `ptc-psychoscript`、`jillclimb` → `ptc-jillclimb` 均可用。这是部署状态核验，不是在日常环境重跑模型。

## 7. 参考基线与待决事项

以下是设计时的源码定位，不要求将同级仓库放到特定机器路径。升级宿主或引擎后，应重新核对这些边界。

| 来源 | 复核位置 |
| --- | --- |
| BSH `0.4.0-alpha.1`，`b6cf05bf2a` | `packages/ptc-runtime/ptc-runtime/src/{index,types}.ts`：服务、状态、错误和回收；`packages/ptc-runtime/ptc-runtime-node/tests/{scoped-repl-mode,persistent}.spec.ts`：跨轮行为 |
| 同一 BSH 版本 | `packages/core/tool-registry-ptc/src/{index,ptc}.ts`：SDK、绑定和消费者；`packages/computer-use/cua/src/tool-registration.ts`：隔离注册；`scripts/build-aot-web-host.ts`：AOT 共享导出 |
| dsh-swarm `f7cd61e`、`d51fafa` | 后续适配和指引提交。`packages/plugin/src/{runtimes,runner}.ts`：默认解析、隔离实例与释放；`packages/protocol/src/guidance.ts`、`skills/dsh-swarm/SKILL.md`：选型指引。实验快照另见 [Stage D](docs/BENCHMARKS.md#stage-d)。 |
| [Psychoscript 0.21.0](https://www.npmjs.com/package/psychoscript/v/0.21.0) | [实验性 Session](https://github.com/anomalyco/psychoscript#experimental-persistent-sessions)、[宿主函数](https://github.com/anomalyco/psychoscript#host-functions)、[限制](https://github.com/anomalyco/psychoscript#limits) |
| [jillclimb `e5474ac912`](https://github.com/openai/jillclimb/tree/e5474ac9121e949be6c1de8c71cf2e58aa5415dc) | [预算模型](https://github.com/openai/jillclimb/blob/e5474ac9121e949be6c1de8c71cf2e58aa5415dc/lib/runtime/credit/lib.rs)、[补给机制](https://github.com/openai/jillclimb/blob/e5474ac9121e949be6c1de8c71cf2e58aa5415dc/lib/runtime/fuel_pump/lib.rs)、[任务与快照测试](https://github.com/openai/jillclimb/blob/e5474ac9121e949be6c1de8c71cf2e58aa5415dc/tests/suites/threads/test.rs) |

本仓库采用 [MIT 许可证](LICENSE)。引擎及其他第三方组件遵循各自的许可证。

**维护边界：** 保留现有归档和配置。默认值调整、宿主升级适配、外部分发与公证均需独立评审，不由本次本机验收授权。
