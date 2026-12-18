# token-slim

一个 DSH 插件，对工具结果做**确定性**的字节级瘦身。

三条设计约束，按优先级排：

1. **不让模型变傻** — 只删零信息量的字节
2. **不让缓存下降** — 改写必须是确定性的，且不注册任何工具
3. **失败的清理不能弄坏请求** — 出错就原样放行

## 为什么是这三个变换

模型能从字节里提取的信息，取决于 token 化后的序列。有三类字节**无论怎么删都不改变信息**：

**ANSI 转义序列** — 终端颜色、光标移动。文本进 prompt 时这些序列只是噪声 token，模型既看不到颜色也看不到光标。

**行尾空白** — `foo   \n` 和 `foo\n` 是同一个信息。多出来的空格会成为额外 token。

**多余的空行** — 2 个以上连续空行分隔的内容，压到 2 个不损失任何结构。

反例（这个插件**不做**的）：

- 摘要/压缩文本 — 模型少看到内容，是变傻
- 截断长输出 — 同上
- 改变代码缩进/格式 — 缩进本身有语义
- 删除 JSON 的键或空格 — 有些场景空格有语义

## 两处曾经的「信息损失」已经解决

早期版本为了省字节，直接删掉了行尾空白和多余空行，这确实丢信息。现在都不丢了：

**行尾空白按工具区分**。终端输出里的行尾空格是渲染填充，模型用不上；但**文件内容里它是数据**——如果你让模型检查「这个文件有没有尾随空格」，删了它就答不出来。所以 `preserveTools`（默认 `['read']`）里的工具输出**一个字节都不动**，其余工具照常清理。

**空行数量可还原**。连着 40 个空行压成 2 个之后，输出里会有一行 `[+38 blank lines]`——被删掉的数量写在正文里，模型数得出来。而且只在空行段长过 `blankRunThreshold`（默认 25）时才动手，因为这个标记本身要花约 20 字节，短段压缩反而净变大。

**文本块上的字段原样保留**。改写只换 `text`，块上的 `cache_control`、`id` 等附加字段都保留；`result.value`（规范化 JSON 值）也不动。

两条额外的安全线：

- **JSON 文档里绝不插标记**——多一行会让 payload 无法解析，比省那点字节糟得多
- **净变大就放弃**——整个块（含注解头）必须严格小于输入，否则原样透传

想要绝对的字节保真，把 `lossless: true` 打开：只去 ANSI 转义和 CRLF，空格和空行一个不动。

## 确定性是缓存的生命线

`same input → same output` 不是锦上添花，是核心保证。

在 `tools/post-execute` 里改写的结果会进入会话历史，成为下一次请求前缀的一部分。如果改写是确定性的，历史是稳定的；如果不确定（比如按百分比阈值决定是否保留原文），同一工具在不同时机产出不同结果，**前缀当场断裂，缓存命中率崩塌**。

所以这个插件没有「节省少于 X% 就不动」的选项——那会让同一内容在阈值边缘摇摆。

## 与 dsh-plugin-save-token 的关系

不冲突，可以同时装：

| | save-token | token-slim |
|---|---|---|
| 位置 | `tools/post-execute` | `tools/post-execute` |
| 策略 | 压缩/编码，原文落盘 | 字节级清理，无可逆部分 |
| 适用 | 大块结构化输出 | 一切文本输出 |
| 可逆 | 是（save_token_expand） | 不需要（删的是零信息字节） |

执行顺序按插件注册顺序，两者都是 waterfall，先注册先处理。save-token 压缩过的小块，token-slim 会跳过（低于 `minBytes`）。

## 安装

```bash
dsh plugin add /path/to/token-slim
```

## 配置

```yaml
- insert:
    - id: token-slim
      name: 'dsh-token-slim'
      config:
        enabled: true
        minBytes: 600            # 小于此大小的结果跳过
        maxBlankRun: 2           # 压缩后保留几个空行
        blankRunThreshold: 25    # 空行段至少这么长才压缩（标记成本）
        trimPerLine: true        # 去行尾空白（preserveTools 除外）
        stripAnsi: true          # 去 ANSI 转义
        annotate: true           # 加一行「省了多少」的头
        lossless: false          # true = 只去 ANSI/CRLF，别的一律不动
        preserveTools: ['read']  # 这些工具的输出是文件内容，绝不改写
```

## 隐私

不落盘任何内容。所有处理都在内存里，结果直接进会话流。

## 测试

```bash
node test.mjs            # 行为：确定性、ANSI、CRLF、压缩、跳过
node waterfall-test.mjs  # 交互：value 形式、混合数组、10MB
node edges-test.mjs      # 边界：中文按字节、阈值联动、JSON 安全
node lossless-test.mjs   # 信息保真：行尾空白、空行可还原、preserveTools 零改动
```

97 项，重点覆盖：

- **信息保真**：`read` 工具的输出零改动（含 ANSI 与 CRLF）、空行数可还原、JSON 不被破坏
- **确定性**：同输入必同输出（缓存的命脉）
- **不注册工具**：工具 schema 属于前缀，多一个就打断缓存
- **宿主真实契约**：`tools/post-execute` 的成功结果是 `isError: false`（没有 `kind` 字段），失败结果是 `isError: true`；监听器通过**返回值**提交 decision（`next()` 不接参数）
- **瀑布组合**：与下游/外层插件按真实 cordis waterfall 组合，`value` 决策不碰
- **块字段保留**：改写只换 `text`，`cache_control`/`id` 等字段保留
- **形状保持**：非数组 content 不改写
- **净变大放弃**：注解头成本超过节省时原样透传，且摘要里声称的节省等于实际净节省（含头部字节）
- **边界**：阈值等于空行数时压缩、`maxBlankRun` 大于空行数不产生负标记
- **结构化安全**：JSON/YAML/JSONL 不加注解头（否则破坏解析）、普通日志不误判
