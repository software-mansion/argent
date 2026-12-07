[![Argent: npx @swmansion/argent@latest init](assets/banner.png)](https://argent.swmansion.com)

<p align="center"><a href="README.md">English</a> | <a href="README.ja.md">日本語</a> | <b>简体中文</b></p>

<p align="center"><a href="https://glama.ai/mcp/servers/software-mansion/argent"><img alt="software-mansion/argent MCP server" src="https://glama.ai/mcp/servers/software-mansion/argent/badges/score.svg" /></a></p>

**[Argent](https://argent.swmansion.com)** 是一套为智能体优化的工具集，用于验证、检查和诊断移动应用、Web 应用和桌面应用。它为你的编程智能体提供在应用中点按操作的手指，以及检查应用和分析性能的高效工具。你可以用它确认改动是否生效或追查问题，操作更快，消耗的上下文也更少。

Argent 覆盖移动端、Web、桌面和电视平台（[查看支持的平台](https://docs.swmansion.com/argent/docs/fundamentals/supported-platforms/)）。它支持原生应用以及 React Native、Expo、Flutter 等框架。你可以通过 MCP 或 CLI 将它接入 Claude Code、Codex、Cursor 等智能体：

```bash
npx @swmansion/argent@latest init  # pnpm: pnpm dlx @swmansion/argent@latest init
```

![Argent 操作演示](assets/showcase.gif)

## Argent 能做什么？

- **交互操作：** 点按、滑动、双指缩放、旋转、输入文字或按下硬件按键。在电视上可以使用方向键，在桌面应用中可以使用鼠标和键盘。
- **端到端测试：** 录制一次操作流程，之后就能按相同的步骤重放，用于复现问题或运行冒烟测试。
- **视觉回归测试：** 将截图与已保存的基准图像进行比较，利用 OCR 检查文本，同时考虑字体差异。
- **性能分析：** 使用 Hermes、React DevTools、Xcode Instruments 和 Perfetto 检查渲染情况、查找 CPU 热点并诊断卡顿问题。
- **调试：** 查看日志、执行 JavaScript 表达式并检查原生组件树和 React 组件树。除了原生网络流量，还可以查看 JavaScript 通过 `XMLHttpRequest`（包括 Axios 发起的调用）或 `fetch`（包括 Expo 的实现）发出的请求。
- **React Native：** 无需额外配置，即可构建、启动和迭代开发应用。

想查看工具列表，可以问智能体：“Argent 能做什么？”

## 文档（英文）

[安装](https://docs.swmansion.com/argent/docs/fundamentals/installation/) · [支持的平台](https://docs.swmansion.com/argent/docs/fundamentals/supported-platforms/) · [CLI](https://docs.swmansion.com/argent/docs/reference/cli/) · [编辑器](https://docs.swmansion.com/argent/docs/reference/editors/)

## 隐私

遥测默认开启，可通过 `argent telemetry disable` 关闭。详见[隐私声明](Telemetry.md)。

## 许可证

Argent 采用混合许可模式。**源代码**基于 [Apache License 2.0](LICENSE.txt) 发布。**专有二进制文件**（各平台的 `bin/<platform>/simulator-server` 和 `bin/darwin/ax-service` 可执行文件，以及 `native-devtools-ios` 中的 `.dylib` 文件）是 Software Mansion S.A. 的知识产权，仅授权在本项目内使用。未经明确书面许可，禁止对其进行反编译、逆向工程或再分发。使用 Argent 即表示你知悉并同意上述许可结构。完整内容请参阅 [LICENSE](LICENSE.txt)。

## Argent 由 Software Mansion 打造

[Software Mansion](https://swmansion.com) 成立于 2012 年，是一家在 Web 和移动应用开发方面经验丰富的软件公司。我们是 React Native 核心贡献者，擅长解决各类 React Native 问题。我们可以帮你打造下一款理想产品。[联系我们。](https://swmansion.com/contact/projects?utm_source=argent&utm_medium=readme)

[![Software Mansion](https://logo.swmansion.com/logo?color=white&variant=desktop&width=150&tag=argent-github "Software Mansion")](https://swmansion.com)

<p align="center"><a href="https://swm-delivery.com/www/delivery/ck-slug.php?zoneid=zone-gh-argent-1&amp;n=1"><img alt="Ad" src="https://swm-delivery.com/www/images/zone-gh-argent-1?n=1" /></a>
<a href="https://swm-delivery.com/www/delivery/ck-slug.php?zoneid=zone-gh-argent-2&amp;n=1"><img alt="Ad" src="https://swm-delivery.com/www/images/zone-gh-argent-2?n=1" /></a>
<a href="https://swm-delivery.com/www/delivery/ck-slug.php?zoneid=zone-gh-argent-3&amp;n=1"><img alt="Ad" src="https://swm-delivery.com/www/images/zone-gh-argent-3?n=1" /></a></p>
