// Semantic edges never covered: annotate+downstream interplay, byte-vs-char
// accounting, minBytes on byte boundaries, and the annotate header's own cost.
import { apply } from '../token-slim/index.js'

let fails = 0
function check(label, cond, detail) {
  if (cond) console.log(`  ok   ${label}`)
  else { fails += 1; console.log(`  FAIL ${label} ${detail === undefined ? '' : JSON.stringify(detail)}`) }
}

function ctx() {
  const handlers = {}
  return {
    handlers,
    effect(fn) { return fn() },
    on(e, l) { handlers[e] = l; return () => {} },
    logger: { debug() {} },
  }
}

async function slim(h, content, cfgPatch) {
  const result = { isError: false, content }
  const inner = { kind: 'accept' }
  const out = await h.handlers['tools/post-execute'](
    { name: 't', arguments: {} },
    result,
    () => inner
  )
  const decision = out === inner ? undefined : out
  return { out, captured: decision === undefined ? [] : [decision], decision, body: (i = 0) => {
    const src = decision?.content ?? content
    const b = Array.isArray(src) ? src[i] : src
    return b?.type === 'text' ? b.text : undefined
  } }
}

const bytes = (s) => Buffer.byteLength(s, 'utf8')

console.log('=== A. 多字节字符（中文）：字节账本 vs 字符账本 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: true })
  // 中文 3 字节/字符。600 字符 = 1800 字节，无任何可清理内容
  const raw = '中'.repeat(600)
  const { decision, body } = await slim(h, [{ type: 'text', text: raw }])
  const t = decision?.content?.[0]?.text ?? body()
  check('纯中文无浪费时保持原样', t === raw, { len: t?.length })
}

console.log('\n=== B. minBytes 用字节而非字符：中文边界 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 600, annotate: false })
  // 200 个中文 = 600 字节，恰好压线。带 1 个行尾空白 => 601 字节 > 600，应处理
  const raw = '中'.repeat(200) + ' \n'
  const { decision, body } = await slim(h, [{ type: 'text', text: raw }])
  const t = decision ? decision.content[0].text : body()
  check('601 字节（>600）被处理', typeof t === 'string' && !t.includes(' \n'), t?.slice(-10))
  // 199 个中文 = 597 字节 < 600，不处理
  const raw2 = '中'.repeat(199) + ' \n'
  const { captured } = await slim(h, [{ type: 'text', text: raw2 }])
  check('597 字节（<600）跳过', captured[0] === undefined, captured[0])
}

console.log('\n=== C. CRLF 输入：\\r 会怎样 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false })
  // Windows 工具输出常带 \r\n；split('\n') 会留 \r 在行尾，
  // 而 trim 只去空格和 tab——\r 是否被清掉？
  const raw = 'line1\r\nline2\r\n\r\n\r\nline3\r\n'
  const { decision } = await slim(h, [{ type: 'text', text: raw }])
  const t = decision.content[0].text
  console.log(`    输出: ${JSON.stringify(t)}`)
  check('CRLF 的 \\r 被清除（不残留）', !t.includes('\r'), JSON.stringify(t))
}

console.log('\n=== D. 注解头自身的成本：小块结果加头反而变大？ ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: true, maxBlankRun: 2 })
  // 结果有少量浪费（比如 5 字节），但注解头 ~30 字节——加了头净变大
  const raw = 'a   \n\n\n\n\n\n\n\nb   \n'
  const before = bytes(raw)
  const { decision, body } = await slim(h, [{ type: 'text', text: raw }])
  const t = decision ? decision.content[0].text : body()
  const after = bytes(t)
  console.log(`    原 ${before}B -> 输出 ${after}B`)
  check('净结果不变大（头抵消时就放弃改写）', after <= before, { before, after })
}

console.log('\n=== E. maxBlankRun 与阈值联动 ===')
{
  // A run below blankRunThreshold is kept, so maxBlankRun only applies once the
  // run is long enough for the count marker to pay for itself (~20 bytes).
  async function run(params, raw) {
    const h = ctx()
    apply(h, { enabled: true, minBytes: 0, annotate: false, ...params })
    const inner = { kind: 'accept' }
    const out = await h.handlers['tools/post-execute'](
      { name: 'pwsh', arguments: {} },
      { isError: false, content: [{ type: 'text', text: raw }] },
      () => inner,
    )
    return out === inner ? undefined : out
  }

  const longRun = 'a\n' + '\n'.repeat(60) + 'b'
  const above = await run({ maxBlankRun: 1, blankRunThreshold: 20 }, longRun)
  const aboveText = above?.content?.[0]?.text ?? longRun
  check('阈值以上的长空行段被压缩并加标记', aboveText.includes('[+') && aboveText.includes('blank lines'), JSON.stringify(aboveText.slice(0, 40)))

  const below = await run({ maxBlankRun: 1, blankRunThreshold: 100 }, longRun)
  check('阈值以下原样透传', below === undefined, below)

  // 短段：即使阈值很低，标记成本也超过收益，应放弃
  const shortRun = 'a\n\n\n\nb'
  const short = await run({ maxBlankRun: 1, blankRunThreshold: 2 }, shortRun)
  check('短段因净变大而放弃改写', short === undefined, short)
}

console.log('\n=== F. 只有空白的结果 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false })
  const raw = '\n\n\n\n\n   \n\t\n'
  const { decision } = await slim(h, [{ type: 'text', text: raw }])
  const t = decision.content[0].text
  console.log(`    输出: ${JSON.stringify(t)}`)
  check('纯空白结果压到空字符串', t === '', JSON.stringify(t))
}

console.log('\n=== G. 注解头的字节计入输出：claim 与实际一致 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: true })
  // 浪费必须远大于注解头（~30B），否则净变大、整个改写被放弃
  const raw = 'a'.repeat(1000) + '\n\n\n\n\n\n\n\n\n\n' + 'b'.repeat(400)
  const before = bytes(raw)
  const { decision, body } = await slim(h, [{ type: 'text', text: raw }])
  const t = decision ? decision.content[0].text : body()
  if (!decision) {
    check('浪费不足以覆盖注解头时放弃改写', bytes(body()) >= before, { before, after: bytes(body()) })
  } else {
    const m = t.match(/token-slim: (\d+)B/)
    const claimed = m ? Number(m[1]) : null
    const headerLine = t.split('\n')[0] + '\n'
    const bodyBytes = bytes(t) - bytes(headerLine)
    const actualSaved = before - bytes(t)
    check('注解头声明的节省与实际一致', claimed !== null && Math.abs(claimed - actualSaved) <= 2, { claimed, actualSaved })
    check('净节省为正', bytes(t) < before, { before, after: bytes(t) })
  }
}

console.log('\n=== H. ANSI 序列跨行：多行转义是否完整剥离 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false })
  // ANSI CSI 可以跨多行内容
  const raw = '\x1b[1;32mSTART\nMIDDLE LINE\x1b[0m\nend\n'
  const { decision } = await slim(h, [{ type: 'text', text: raw }])
  const t = decision.content[0].text
  check('跨行 ANSI 完整剥离', !t.includes('\x1b'), JSON.stringify(t))
  check('内容保留', t.includes('START') && t.includes('MIDDLE LINE') && t.includes('end'), t)
}

console.log('\n=== I. 空数组 content ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0 })
  const { captured } = await slim(h, [])
  check('空数组透传', captured[0] === undefined, captured[0])
}

console.log('\n=== J. JSONL（每行一个 JSON 对象）不得被注解头打断 ===')
{
  // Pure JSONL with trailing whitespace: slimming is fine, but no header line
  // may be prepended, or the first record stops parsing as JSON.
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: true })
  const line = '{"a":1,"b":"payload-' + 'x'.repeat(40) + '"}' + '   '
  const raw = Array(30).fill(line).join('\n')
  const { decision, body } = await slim(h, [{ type: 'text', text: raw }])
  const t = decision?.content?.[0]?.text ?? body()
  check('JSONL 首行仍是 JSON，不是注解头', t.split('\n')[0].trimStart().startsWith('{'), t.slice(0, 40))
  let parsed = 0
  let broke = false
  try {
    for (const l of t.split('\n')) {
      if (!l.trim()) continue
      JSON.parse(l)
      parsed += 1
    }
  } catch {
    broke = true
  }
  check('JSONL 逐行仍可解析（30 行）', !broke && parsed === 30, { broke, parsed })
  check('JSONL 行尾空格确实被清理（有节省）', t.length < raw.length, { before: raw.length, after: t.length })
}

console.log('\n=== K. 普通 JSON 文档仍按原逻辑保留可解析 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: true })
  const raw = JSON.stringify({ a: 1, b: 'x   '.repeat(30) }, null, 2) + '   \n'
  const { decision, body } = await slim(h, [{ type: 'text', text: raw }])
  const t = decision?.content?.[0]?.text ?? body()
  let ok = true
  try { JSON.parse(t) } catch { ok = false }
  check('带行尾空格的 JSON 文档解析不坏', ok, t.slice(0, 60))
}

console.log(fails === 0 ? '\nALL PASS' : `\n${fails} FAILURE(S)`)
process.exit(fails === 0 ? 0 : 1)
