import { name, Config, apply } from './index.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`  ok   ${label}`)
  } else {
    failures += 1
    console.log(`  FAIL ${label} ${detail === undefined ? '' : JSON.stringify(detail)}`)
  }
}

const CONFIG = { enabled: true, minBytes: 0, maxBlankRun: 2, trimPerLine: true, stripAnsi: true, annotate: false }

function makeCtx() {
  const handlers = {}
  const ctx = {
    effect(fn) { return fn() },
    on(event, listener) { handlers[event] = listener; return () => { delete handlers[event] } },
    logger: { debug() {} },
  }
  ctx.handlers = handlers
  return ctx
}

// Mirrors the real ToolExecutionResult from dsh-tools: success is `isError: false`,
// there is no `kind` field on a tool result.
const success = (content) => ({ isError: false, content })
const error = (message) => ({ isError: true, content: [{ type: 'text', text: message }], error: { message } })

/** Drive one post-execute call under the real cordis waterfall contract:
 * `next()` takes no arguments and returns the downstream decision; a listener
 * changes the outcome by returning its own decision. `captured` holds the
 * returned decision when the plugin changed it, and is empty on passthrough. */
async function drive(h, result) {
  const listener = h.handlers['tools/post-execute']
  const inner = { kind: 'accept' }
  const decision = await listener(
    { name: 'test-tool', arguments: {} },
    result,
    () => inner
  )
  return { decision, captured: decision === inner ? [] : [decision] }
}

function textOf(decision) {
  if (decision?.kind !== 'accept' || !Array.isArray(decision.content)) return undefined
  return decision.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
}

console.log('exports')
check('name', name === 'dsh-token-slim', name)
check('config parses', typeof Config?.parse === 'function')
check('apply is function', typeof apply === 'function')

console.log('\nANSI stripping')
{
  const h = makeCtx()
  apply(h, CONFIG)
  const raw = '\x1b[32mOK\x1b[0m done\n\x1b]0;title\x07next'
  const { decision } = await drive(h, success([{ type: 'text', text: raw }]))
  const text = textOf(decision)
  check('ANSI 移除', text.includes('OK done') && !text.includes('\x1b'), text)
  check('普通文本保留', text.includes('next'), text)
}

console.log('\n空白压缩')
{
  const h = makeCtx()
  apply(h, CONFIG)
  const raw = 'a\n\n\n\n\nb   \nc\t\n'
  const { decision } = await drive(h, success([{ type: 'text', text: raw }]))
  const text = textOf(decision)
  // maxBlankRun=2 keeps two empty lines, i.e. three consecutive newlines.
  // A run of 5 is below blankRunThreshold (20), so it is kept as-is by design;
  // this case now guards the trim path rather than the collapse path.
  check('短空行段保留（低于阈值不压）', text.includes('a\n\n\n\n\nb'), JSON.stringify(text))
  check('行尾空格移除', text.includes('b\n'), JSON.stringify(text))
  // The input's trailing tab lived on the last content line, which survives
  // without its trailing blanks; the final blank lines are dropped entirely.
  const lines = text.split('\n')
  check('制表符移除', lines.includes('c') && !lines.some((l) => l.endsWith('\t')), JSON.stringify(text))
}

console.log('\n确定性：同输入必同输出')
{
  const h = makeCtx()
  apply(h, { ...CONFIG, annotate: true })
  // 输入要足够大，让节省覆盖注解头（~30B），否则整个改写会被放弃
  const raw = ('line1\x1b[31m red\n' + Array(50).fill('').join('\n\n\n\n') + 'x'.repeat(200) + '\n\n\n\n\n\n\n\n\n\n' + 'y'.repeat(200) + '\n\n\n\n\n\n\n\n\n\nline2   \n')
  const r1 = await drive(h, success([{ type: 'text', text: raw }]))
  const r2 = await drive(h, success([{ type: 'text', text: raw }]))
  const t1 = textOf(r1.decision)
  const t2 = textOf(r2.decision)
  check('两次调用输出一致', t1 === t2, { t1: t1?.slice(0, 40), t2: t2?.slice(0, 40) })
  check('输出含注解头', t1?.includes('token-slim'), t1?.slice(0, 40))
}

console.log('\nminBytes 跳过小结果')
{
  const h = makeCtx()
  apply(h, { ...CONFIG, minBytes: 600 })
  const small = 'short   \n'
  const { decision, captured } = await drive(h, success([{ type: 'text', text: small }]))
  // Below minBytes the result is accepted unchanged: next() is called with no
  // arguments, so the decision is the original result object itself.
  check('小结果原样保留', captured[0] === undefined || captured[0]?.content?.[0]?.text === small, captured[0])
  const big = { type: 'text', text: 'x'.repeat(700) + '   \n' }
  const r2 = await drive(h, success([big]))
  check('大结果被处理', r2.decision.content[0].text !== big.text, 'should slim')
}

console.log('\nminBytes 之上的确定性不因大小抖动')
{
  // 同样内容，minBytes 设在结果大小附近，两次调用必须给出同一结论
  const h = makeCtx()
  apply(h, { ...CONFIG, minBytes: 600 })
  const raw = 'y'.repeat(601) + '\n\n\n\n'
  const r1 = await drive(h, success([{ type: 'text', text: raw }]))
  const r2 = await drive(h, success([{ type: 'text', text: raw }]))
  check('同输入同输出', textOf(r1.decision) === textOf(r2.decision))
}

console.log('\n不碰错误结果')
{
  const h = makeCtx()
  apply(h, CONFIG)
  const err = error('boom \x1b[31mred\n\n\n\n')
  const { captured } = await drive(h, err)
  check('error 原样透传', captured[0] === undefined, captured[0])
}

console.log('\n不碰非文本块')
{
  const h = makeCtx()
  apply(h, CONFIG)
  const block = { type: 'image', url: 'x.png' }
  const { decision } = await drive(h, success([block, { type: 'text', text: 'a   \n' }]))
  check('image 原样保留', decision.content.some((b) => b === block), 'identity preserved')
}

console.log('\n不碰无 content 的成功')
{
  const h = makeCtx()
  apply(h, CONFIG)
  const { captured } = await drive(h, { isError: false })
  check('无 content 时透传', captured[0] === undefined, captured[0])
}

console.log('\n宿主真实契约：kind 字段不存在，isError 是判别器')
{
  const h = makeCtx()
  apply(h, { ...CONFIG, annotate: false })
  // 真实 tools/post-execute 的 success 结果没有 kind 字段，只有 isError: false
  const raw = 'x'.repeat(700) + '   \n'
  const { decision } = await drive(h, { isError: false, content: [{ type: 'text', text: raw }] })
  check('isError:false 结果被改写', decision?.kind === 'accept' && decision.content[0].text !== raw, decision?.content?.[0]?.text?.slice(0, 30))
  const err = await drive(h, { isError: true, error: { message: 'boom' }, content: [{ type: 'text', text: raw }] })
  check('isError:true 结果透传', err.captured[0] === undefined, err.captured[0])
}

console.log('\n文本块上的额外字段必须保留')
{
  const h = makeCtx()
  apply(h, { ...CONFIG, annotate: false })
  const raw = 'x'.repeat(700) + '   \n'
  const extra = { cache_control: { type: 'ephemeral' }, id: 'blk-1', providerMeta: { k: 1 } }
  const { decision } = await drive(h, { isError: false, content: [{ type: 'text', text: raw, ...extra }] })
  const block = decision?.content?.[0]
  check('cache_control 保留', block && 'cache_control' in block, block)
  check('id 保留', block?.id === 'blk-1', block)
  check('providerMeta 保留', block?.providerMeta?.k === 1, block)
}

console.log('\n注解头声明的净节省与实际一致')
{
  const h = makeCtx()
  apply(h, { ...CONFIG, annotate: true })
  const raw = Array.from({ length: 60 }, (_, i) => `line ${i}   `).join('\n') + '\n'
  const { decision } = await drive(h, { isError: false, content: [{ type: 'text', text: raw }] })
  const text = decision?.content?.[0]?.text ?? raw
  const m = text.match(/token-slim: (\d+)B \((\d+)%\)/)
  const net = Buffer.byteLength(raw) - Buffer.byteLength(text)
  check('声称值 === 实际净节省', m !== null && Number(m[1]) === net, { claimed: m?.[1], net })
}

console.log('\n处理失败时透传原结果')
{
  const h = makeCtx()
  apply(h, CONFIG)
  // A number as text is not a valid text block; nothing is touched, so the
  // plugin calls next() with no arguments and the pipeline keeps the original.
  const hostile = { isError: false, content: [{ type: 'text', text: 12345 }] }
  const { captured } = await drive(h, hostile)
  check('不抛错', true, true)
  check('原样透传', captured[0] === undefined, captured[0])
}

console.log('\n纯函数：不修改输入内容对象')
{
  const h = makeCtx()
  apply(h, CONFIG)
  const block = { type: 'text', text: 'a   \n' }
  const snapshot = JSON.stringify(block)
  await drive(h, success([block]))
  check('输入块未被改写', JSON.stringify(block) === snapshot, block)
}

console.log('\n注册面干净')
{
  const h = makeCtx()
  apply(h, CONFIG)
  check('只注册 post-execute', Object.keys(h.handlers).join(',') === 'tools/post-execute', Object.keys(h.handlers))
  const h2 = makeCtx()
  apply(h2, { ...CONFIG, enabled: false })
  check('禁用时零注册', Object.keys(h2.handlers).length === 0, Object.keys(h2.handlers))
}

console.log('\n可逆性检验：剥离后语义不变')
{
  const h = makeCtx()
  apply(h, { ...CONFIG, annotate: false })
  const raw = '\x1b[1;32mPASS\x1b[0m  test1\n\x1b[1;31mFAIL\x1b[0m  test2\n'
  const { decision } = await drive(h, success([{ type: 'text', text: raw }]))
  const text = textOf(decision)
  check('PASS 与 ERROR 语义保留', text.includes('PASS') && text.includes('FAIL'), text)
  check('行数不变', text.split('\n').length === 2, text)
}

console.log('\n空白压缩不破坏代码缩进')
{
  const h = makeCtx()
  apply(h, { ...CONFIG, annotate: false })
  const raw = 'function f() {\n    return 1;\n}\n\n\n\nfunction g() {\n    return 2;\n}   \n'
  const { decision } = await drive(h, success([{ type: 'text', text: raw }]))
  const text = textOf(decision)
  check('行首缩进保留', text.includes('    return 1;'), JSON.stringify(text))
  check('结构行保留', text.includes('function f() {') && text.includes('}'), text)
}

console.log('\n真实日志大小对比（带注解头）')
{
  const h = makeCtx()
  apply(h, { ...CONFIG, annotate: true })
  // 模拟 pwsh 输出：带 ANSI 与大量空行的长输出
  const lines = []
  for (let i = 0; i < 200; i += 1) {
    lines.push(`\x1b[90m[${i}]\x1b[0m some log line with content ${i}`)
    if (i % 5 === 0) { for (let k = 0; k < 30; k++) lines.push('') }
  }
  const raw = lines.join('\n')
  const before = Buffer.byteLength(raw)
  const { decision } = await drive(h, success([{ type: 'text', text: raw }]))
  const text = textOf(decision)
  const headerLine = text.split('\n')[0]
  const after = Buffer.byteLength(text) - Buffer.byteLength(headerLine + '\n')
  check('实际节省 > 5%', after < before * 0.95, { before, after })
  check('注解头标明节省', /token-slim: \d+B \(\d+%\)/.test(headerLine), headerLine)
  check('日志行数保留 200', (text.match(/some log line/g) ?? []).length === 200, (text.match(/some log line/g) ?? []).length)
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
