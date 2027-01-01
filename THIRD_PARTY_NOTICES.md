# Third-Party Notices

dsh-paper 以 [MIT](LICENSE) 发布。它依赖下列第三方软件，每个项目仍归各自的许可管辖。

本文件列 **直接依赖** 与 **运行时传递闭包**。开发期工具（测试、构建、发布脚本）不进入 npm 产物，不在此表。完整的传递闭包与精确版本记录在 [`package-lock.json`](package-lock.json)，可用 `npm ls --all` 复核。

本插件自身代码、界面、文档与图形资产归 MIT；下表组件各有其许可，两者不因同处一个安装树而混同。

## 直接运行时依赖

插件在运行时直接 `import` 的包，随插件一起被安装。

| 包                           | 版本    | 许可 | 上游                                                                    |
| ---------------------------- | ------- | ---- | ----------------------------------------------------------------------- |
| `@citation-js/core`          | 0.9.0   | MIT  | [citation-js/citation-js](https://github.com/citation-js/citation-js)   |
| `@citation-js/plugin-bibtex` | 0.9.0   | MIT  | [citation-js/citation-js](https://github.com/citation-js/citation-js)   |
| `@citation-js/plugin-csl`    | 0.9.0   | MIT  | [citation-js/citation-js](https://github.com/citation-js/citation-js)   |
| `@citation-js/plugin-ris`    | 0.9.0   | MIT  | [citation-js/citation-js](https://github.com/citation-js/citation-js)   |
| `@xmldom/xmldom`             | 0.9.12  | MIT  | [xmldom/xmldom](https://github.com/xmldom/xmldom)                       |
| `https-proxy-agent`          | 9.1.0   | MIT  | [TooTallNate/proxy-agents](https://github.com/TooTallNate/proxy-agents) |
| `katex`                      | 0.16.47 | MIT  | [KaTeX/KaTeX](https://github.com/KaTeX/KaTeX)                           |
| `socks`                      | 2.8.10  | MIT  | [JoshGlazebrook/socks](https://github.com/JoshGlazebrook/socks)         |

## 运行时传递依赖

由上面那些包引入，同样随插件一起被安装。

| 包                      | 版本   | 许可                 | 上游                                                                          |
| ----------------------- | ------ | -------------------- | ----------------------------------------------------------------------------- |
| `@citation-js/date`     | 0.5.1  | MIT                  | [citation-js/date](https://github.com/citation-js/date)                       |
| `@citation-js/name`     | 0.4.2  | MIT                  | [citation-js/name](https://github.com/citation-js/name)                       |
| `agent-base`            | 9.0.0  | MIT                  | [TooTallNate/proxy-agents](https://github.com/TooTallNate/proxy-agents)       |
| `citeproc`              | 2.4.63 | CPAL-1.0 OR AGPL-1.0 | [juris-m/citeproc-js](https://github.com/juris-m/citeproc-js)                 |
| `commander`             | 8.3.0  | MIT                  | [tj/commander.js](https://github.com/tj/commander.js)                         |
| `debug`                 | 4.4.3  | MIT                  | [debug-js/debug](https://github.com/debug-js/debug)                           |
| `ip-address`            | 10.7.5 | MIT                  | [beaugunderson/ip-address](https://github.com/beaugunderson/ip-address)       |
| `moo`                   | 0.5.3  | BSD-3-Clause         | [tjvr/moo](https://github.com/tjvr/moo)                                       |
| `ms`                    | 2.1.3  | MIT                  | [vercel/ms](https://github.com/vercel/ms)                                     |
| `proxy-agent-negotiate` | 1.1.0  | MIT                  | [TooTallNate/proxy-agents](https://github.com/TooTallNate/proxy-agents)       |
| `smart-buffer`          | 4.2.0  | MIT                  | [JoshGlazebrook/smart-buffer](https://github.com/JoshGlazebrook/smart-buffer) |
| `sync-fetch-undici`     | 0.7.1  | MIT                  | [larsgw/sync-fetch](https://github.com/larsgw/sync-fetch)                     |
| `whatwg-mimetype`       | 5.0.0  | MIT                  | [jsdom/whatwg-mimetype](https://github.com/jsdom/whatwg-mimetype)             |

## 随包分发的字体

插件自带两款中文兜底字体（D207），位于 `lib/fonts/`。它们**不是 npm 依赖**，是从 Google Fonts 取完整字体后自行子集化的产物（GB2312 一级常用字 3755 + ASCII + 常用标点，共 3880 字）。

| 字体          | 文件                       | 大小   | 许可        | 上游                                                        |
| ------------- | -------------------------- | ------ | ----------- | ----------------------------------------------------------- |
| Noto Serif SC | `NotoSerifSC-common.woff2` | 679 KB | SIL OFL 1.1 | [notofonts/noto-cjk](https://github.com/notofonts/noto-cjk) |
| Noto Sans SC  | `NotoSansSC-common.woff2`  | 525 KB | SIL OFL 1.1 | [notofonts/noto-cjk](https://github.com/notofonts/noto-cjk) |

**OFL 的要求**：保留版权声明与许可原文；若修改了字体，不得使用原作者的保留字体名作为自己的产品名。因此，本插件把子集声明为 `Paper Noto Serif SC` / `Paper Noto Sans SC` 两个自有族名，字体本位图的派生也未被用于宣传。

## 移植的纸面渲染与纸样（Typewriter Nocturne → dsh-nocturne）

阅读器的纸张观感不是本插件的原创：六张纸的纸样、亮/暗两套墨色与 `surface` 材质参数，以及
纸面画布的两趟 WebGL2 管线（顶点 / SURFACE / LIGHT 三段 GLSL、MRT 帧缓冲、环境光与亮度档）
都**逐字移植**自 DSH 插件 dsh-nocturne（MIT），而 dsh-nocturne 的这些光学与材质配方又移植自
Typewriter Nocturne（MIT, © Chaosnap）。本插件不对数值调色，只把灯按上游 `uLamp=0` 的路径钉死。

移植落点：`lib/paper-sheets.js`（纸样与墨色，经 `scripts/sync-paper-sheets.mjs` 嵌入
`lib/client.js`）与 `lib/client-parts/05-paper-surface.js`（着色器与两趟管线，嵌入 `lib/client.js`）。

Source: <https://github.com/rinDBeans/dsh-nocturne> · <https://github.com/Chaosnap/Typewriter-Nocturne>

```
MIT License

Copyright (c) Chaosnap

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

`dsh-nocturne` 自身的修改版权归其作者，同样以 MIT 分发；上面的版权行与许可原文按原项目保留。
## 由宿主提供（不随本包安装）

这些包由 DSH 宿主在运行时供给，本插件的 `package.json` 只在 `peerDependencies` 里声明版本区间，不把副本装进自己的安装树。

| 包                         | 版本区间       | 许可 | 上游                                                                                  |
| -------------------------- | -------------- | ---- | ------------------------------------------------------------------------------------- |
| `@deepseek-ai/schemastery` | `^3.21.0 \|\| ^3.21.1-alpha.1` | MIT  | [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)       |
| `@deepseek-ai/cosmokit`    | 随 schemastery | MIT  | [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)       |
| `@standard-schema/spec`    | 随 schemastery | MIT  | [standard-schema/standard-schema](https://github.com/standard-schema/standard-schema) |

## 需要单独说明的许可

**`citeproc`（CPAL-1.0 OR AGPL-1.0，双许可）** 是唯一非宽松许可的运行时组件，经 `@citation-js/plugin-csl` 引入 CSL 引用渲染。本插件按 **CPAL-1.0** 一支使用：只在本地进程内调用它的渲染能力，不修改其源码，也不通过网络向用户提供其功能。若你分发本插件，需要一并满足 CPAL-1.0 对分发者的要求；`node_modules/citeproc/LICENSE` 随包提供原文。

**`moo`（BSD-3-Clause）** 是唯一非 MIT 的宽松许可，经 `@citation-js/plugin-bibtex` 引入。BSD-3-Clause 与 MIT 兼容，保留版权声明即可。

其余全部为 MIT。

## 复核方式

```bash
npm ls --all                                              # 运行时闭包与版本
npm query ":attr(license)" | jq -r '.[] | "\(.name) \(.version) \(.license)"' | sort   # 逐包许可
```

改动依赖后请同步本表；`package-lock.json` 是版本的唯一真源，本表是许可的说明面。
