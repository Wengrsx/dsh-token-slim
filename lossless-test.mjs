// Proves the two information losses are gone: trailing whitespace on content
// tools survives, and blank-line counts stay recoverable.
import { apply } from '../token-slim/index.js'

let fails = 0
function check(label, cond, detail) {
  if (cond) console.log(`  ok   ${label}`)
  else { fails += 1; console.log(`  FAIL ${label} ${detail === undefined ? '' : JSON.stringify(detail)}`) }
}
function ctx() {
  const handlers = {}
  return { handlers, effect: (f) => f(), on: (e, l) => { handlers[e] = l; return () => {} }, logger: { debug() {} } }
}
async function drive(h, result, toolName = 't') {
  const inner = { kind: 'accept' }
  const decision = await h.handlers['tools/post-execute'](
    { name: toolName, arguments: {} }, result,
    () => inner,
  )
  const touched = decision !== inner
  return { decision: touched ? decision : undefined, captured: touched ? [decision] : [], touched }
}
const textOf = (r, fallback) => r.decision?.content?.[0]?.text ?? fallback

console.log('=== 1. 行尾空白：read 工具（文件内容）完整保留 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false })
  // 文件里真实的尾随空格和 tab：这是数据，模型可能需要知道
  const fileBody = 'line1   \nline2\t\t\nline3\n'
  const { decision, touched } = await drive(h, { isError: false, content: [{ type: 'text', text: fileBody }] }, 'read')
  const out = textOf({ decision }, fileBody)
  console.log('    输出:', JSON.stringify(out))
  check('read 的行尾空白原样保留', out === fileBody, out)
  check('read 完全未被改写', !touched, touched)
}

console.log('\n=== 2. 行尾空白：终端类工具（渲染填充）正常清理 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false })
  const consoleOut = 'OK      \nDONE    \n' + 'x'.repeat(700) + '   \n'
  const { decision } = await drive(h, { isError: false, content: [{ type: 'text', text: consoleOut }] }, 'pwsh')
  const out = textOf({ decision }, consoleOut)
  console.log('    输出尾部:', JSON.stringify(out.slice(0, 20)))
  check('pwsh 的渲染填充被清除', !out.includes('OK      '), out.slice(0, 20))
}

console.log('\n=== 3. 空行数量可恢复：标记记录被删掉的数量 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false, maxBlankRun: 2, blankRunThreshold: 20 })
  // 40 个空行：超过阈值（20），应压成 2 个 + 标记
  const raw = 'before\n' + '\n'.repeat(40) + 'after\n'
  const { decision } = await drive(h, { isError: false, content: [{ type: 'text', text: raw }] }, 'pwsh')
  const out = textOf({ decision }, raw)
  console.log('    输出:', JSON.stringify(out))
  const m = out.match(/\[\+(\d+) blank lines\]/)
  check('输出含空行计数标记', m !== null, out)
  if (m) {
    // 原始 40 个 \n = 40 个空行位置；压缩后 2 个空行 + 标记
    const kept = 2
    const removed = Number(m[1])
    check('数量可还原（被删 + 保留 = 原始）', kept + removed === 40, { kept, removed, total: kept + removed })
  }
}

console.log('\n=== 4. 短空行段不动：标记比空行更贵时不压 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false, maxBlankRun: 2, blankRunThreshold: 20 })
  const raw = 'a\n\n\n\n\nb\n'   // 4 个空行，低于阈值 20
  const { decision } = await drive(h, { isError: false, content: [{ type: 'text', text: raw }] }, 'pwsh')
  const out = textOf({ decision }, raw)
  console.log('    输出:', JSON.stringify(out))
  check('短空行段原样保留（无标记）', !out.includes('blank lines'), out)
  check('4 个空行都在', (out.match(/\n/g) ?? []).length === 5, out)
}

console.log('\n=== 5. JSON 文档不插标记（保持可解析） ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false, maxBlankRun: 2, blankRunThreshold: 2 })
  const doc = JSON.stringify({ a: 1, b: [1, 2, 3] })
  const { decision } = await drive(h, { isError: false, content: [{ type: 'text', text: doc }] }, 'pwsh')
  const out = textOf({ decision }, doc)
  check('JSON 仍可解析', (() => { try { JSON.parse(out); return true } catch { return false } })(), out)
}

console.log('\n=== 6. lossless 模式：只去 ANSI 和 CRLF，别的都不动 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false, lossless: true })
  const raw = '\x1b[31mred\x1b[0m   \r\n\r\n\r\n\r\nplain\r\n'
  const { decision } = await drive(h, { isError: false, content: [{ type: 'text', text: raw }] }, 'pwsh')
  const out = textOf({ decision }, raw)
  console.log('    输出:', JSON.stringify(out))
  check('ANSI 已去除', !out.includes('\x1b'), out)
  check('CRLF 已归一', !out.includes('\r'), out)
  check('行尾空格保留', out.includes('   '), out)
}

console.log('\n=== 7. 确定性：同一输入必同输出 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false, maxBlankRun: 2, blankRunThreshold: 5 })
  const raw = 'a\n' + '\n'.repeat(30) + 'b   \n' + 'y'.repeat(300)
  const r1 = await drive(h, { isError: false, content: [{ type: 'text', text: raw }] }, 'pwsh')
  const r2 = await drive(h, { isError: false, content: [{ type: 'text', text: raw }] }, 'pwsh')
  check('两次输出一致', textOf(r1, raw) === textOf(r2, raw))
}

console.log('\n=== 8. preserveTools 可自定义 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false, preserveTools: ['grep', 'read'] })
  const body = 'match: foo   \n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\nend\n'
  const { touched } = await drive(h, { isError: false, content: [{ type: 'text', text: body }] }, 'grep')
  check('自定义工具也被保护', !touched, touched)
  const { touched: t2 } = await drive(h, { isError: false, content: [{ type: 'text', text: body }] }, 'pwsh')
  check('未列入的工具仍处理', t2, t2)
}

console.log('\n=== 9. preserveTools 一个字节都不动（含 ANSI 和 CRLF）===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false })
  // read 的输出若有 ANSI 或 CRLF，同样不能动：preserve 先于所有变换
  const raw = '\x1b[31mred\x1b[0m\r\nline   \n'
  const { touched } = await drive(h, { isError: false, content: [{ type: 'text', text: raw }] }, 'read')
  check('read 带 ANSI/CRLF 也原样保留', !touched, touched)
}

console.log('\n=== 10. maxBlankRun 大于空行数时不产生负标记 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false, maxBlankRun: 30, blankRunThreshold: 25 })
  const raw = 'a\n' + '\n'.repeat(27) + 'b' + 'x'.repeat(2000)
  const { decision } = await drive(h, { isError: false, content: [{ type: 'text', text: raw }] }, 'pwsh')
  const out = decision?.content?.[0]?.text ?? raw
  check('无负数标记', !/\[\+-\d+ blank lines\]/.test(out), out.slice(0, 60))
}

console.log('\n=== 11. 空行数恰好等于阈值时压缩（at least 语义）===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false, maxBlankRun: 2, blankRunThreshold: 25 })
  // 25 个空行 = 26 个 \n
  const raw = 'a' + '\n'.repeat(26) + 'b' + 'x'.repeat(2000)
  const { decision } = await drive(h, { isError: false, content: [{ type: 'text', text: raw }] }, 'pwsh')
  const out = decision?.content?.[0]?.text ?? raw
  const m = out.match(/\[\+(\d+) blank lines\]/)
  check('等于阈值也压缩', m !== null, out.slice(0, 40))
  if (m) check('数量正确（25 空行保留 2，删 23）', Number(m[1]) === 23, m[1])
}

console.log('\n=== 12. 带 ANSI 的 JSON：剥离后仍是合法 JSON，且不加注解头 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0 })
  const base = JSON.stringify({ a: 1, b: 'x'.repeat(300), c: [1, 2, 3] }, null, 2)
  const colored = base.split('\n').map((l) => `\x1b[36m${l}\x1b[0m`).join('\n')
  const { decision } = await drive(h, { isError: false, content: [{ type: 'text', text: colored }] }, 'pwsh')
  const out = decision?.content?.[0]?.text ?? colored
  check('JSON 仍可解析', (() => { try { JSON.parse(out); return true } catch { return false } })(), out.slice(0, 60))
  check('不加注解头（否则破坏结构）', !out.includes('token-slim'), out.slice(0, 60))
}

console.log('\n=== 13. YAML 文档（有缩进/列表）：不加注解头 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0 })
  // 真实 YAML 有缩进嵌套或列表项；平铺的 key: value 与日志不可区分，按文本处理
  const yaml = [
    'services:',
    ...Array.from({ length: 30 }, (_, i) => `  svc${i}:${' '.repeat(20)}`),
    '  enabled: true',
  ].join('\n')
  const { decision } = await drive(h, { isError: false, content: [{ type: 'text', text: yaml }] }, 'pwsh')
  const out = decision?.content?.[0]?.text ?? yaml
  check('YAML 不加注解头', !out.includes('token-slim'), out.slice(0, 60))
  check('YAML 行尾仍被清理', !out.includes(' ' + ' '.repeat(19)), out.slice(0, 40))
}

console.log('\n=== 14. 平铺 key: value 视为普通文本（与日志不可区分）===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0 })
  const flat = Array.from({ length: 60 }, (_, i) => `key${i}: value${i}${' '.repeat(20)}`).join('\n')
  const { decision } = await drive(h, { isError: false, content: [{ type: 'text', text: flat }] }, 'pwsh')
  const out = decision?.content?.[0]?.text ?? flat
  check('平铺 key: value 照常处理', out.includes('token-slim'), out.slice(0, 60))
}

console.log('\n=== 15. 纯列表 YAML（只有 - 项）不加头、不插标记 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0 })
  const list = Array.from({ length: 60 }, (_, i) => `- item${i}${' '.repeat(20)}`).join('\n') + '\n'
  const { decision } = await drive(h, { isError: false, content: [{ type: 'text', text: list }] }, 'pwsh')
  const out = decision?.content?.[0]?.text ?? list
  check('纯列表 YAML 不加注解头', !out.includes('token-slim'), out.slice(0, 60))
  check('纯列表 YAML 行尾仍被清理', !out.includes(' ' + ' '.repeat(19)), out.slice(0, 40))

  // 长空行段也不能被替换成标记：那是列表里的空行，改成标记就不是 YAML 了
  const withBlanks = ['- item0', ...Array(100).fill(''), '- item1', 'y'.repeat(800)].join('\n')
  const { decision: d2 } = await drive(h, { isError: false, content: [{ type: 'text', text: withBlanks }] }, 'pwsh')
  const out2 = d2?.content?.[0]?.text ?? withBlanks
  check('纯列表 YAML 不插空行标记', !out2.includes('blank lines'), out2.slice(0, 80))
}

console.log('\n=== 16. lossless 模式不加注解头 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, lossless: true })
  // 带 ANSI，保证有净节省 —— 否则加头判定根本不会走到
  const raw = Array.from({ length: 40 }, () => '\x1b[32mline\x1b[0m   ').join('\n') + '\n'
  const { decision } = await drive(h, { isError: false, content: [{ type: 'text', text: raw }] }, 'pwsh')
  const out = decision?.content?.[0]?.text ?? raw
  check('lossless 不加注解头', !out.includes('token-slim'), out.slice(0, 60))
  check('lossless 仍保留行尾空格', out.includes('line   '), out.slice(0, 40))
}

console.log(fails === 0 ? '\nALL PASS' : `\n${fails} FAILURE(S)`)
process.exit(fails === 0 ? 0 : 1)
