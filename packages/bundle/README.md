# 可选 PTC 运行时 / Optional PTC runtimes

在新会话中选择 `ptc-psychoscript` 或 `ptc-jillclimb`。它们只提供获准的文件、搜索、命令和网页工具；脚本本身不提供原生模块或操作系统沙箱。预设配置中可调整时限、输出大小和引擎预算。

v0.1.2 减少 jillclimb 接收工具结果时的重复复制，保留每次调用 1 亿 Fuel、每次补给 10 万和默认 30 秒超时。旧配置可能仍有显式覆盖。完整读取文件时请核对实际末行与 totalLines，从末行的下一行继续。超限会丢失当前环境，不撤销已执行的工具操作。

面向 BSH 0.4.0-alpha.1 和 macOS arm64。Psychoscript 依赖 Bun 1.5（可设 `PTC_BUN` 绝对路径），jillclimb 使用包内原生程序。请仅安装可信来源的本地包。禁用后新会话不能再选择它们，已有会话请先结束。

Select either preset in a new session. Both expose authorized tools through `run_code`, not Node APIs or OS sandbox enforcement. Configure limits in the preset. Use Bun 1.5 for Psychoscript and the included macOS arm64 worker for jillclimb. End sessions before disabling or removing the bundle. In v0.1.2 jillclimb avoids redundant copying of eligible projected results. The preset still allows 100M fuel per call, with 100,000-unit refills and a 30-second default timeout. Check existing overrides and continue partial reads using the actual last line number.
