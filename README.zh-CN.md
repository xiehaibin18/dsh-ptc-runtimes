# dsh-ptc-runtimes

[English](README.md) | 简体中文 · [设计与开发计划](DESIGN.md)

**当前只有设计和项目骨架。** 这里为 BeepSeek Harness（BSH）的程序化工具调用（PTC）预留两个可选后端。还没有可运行的插件、Rust 二进制或安装入口，BSH 原有的 Bun 后端保持不变。

| 工作区 | 计划职责 |
| --- | --- |
| [Psychoscript](packages/psychoscript/) | 保留会话状态，在调用之间卸载不常用的数据。 |
| [jillclimb](packages/jillclimb/) | 通过 Rust 工作进程计量脚本计算量和活跃内存。 |
| [Bundle](packages/bundle/) | 组合选定的后端，不替换宿主默认配置。 |

先面向 macOS arm64 上的 BSH 与 Bun AOT。Swarm 直接调用工具和 Bun PTC 是两个不同的对照组。尚未验证性能收益，也不承诺其他 DSH 环境兼容。

## 查看项目结构

使用 Bun 1.5，在仓库根目录列出本地工作区：

```sh
bun pm ls
```

[一致性测试](tests/conformance/)与[基准测试](benchmarks/)目前只有目录。无需编译或安装运行时。

## 许可证

[MIT](LICENSE) © 2026 xiehaibin18。
