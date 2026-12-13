// Waterfall interaction risks for token-slim running beside other post-execute
// plugins (save-token is installed on this machine).
import { apply } from '../token-slim/index.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let fails = 0
function check(label, cond, detail) {
  if (cond) console.log(`  ok   ${label}`)
  else { fails += 1; console.log(`  FAIL ${label} ${detail === undefined ? '' : JSON.stringify(detail)}`) }
}

function ctx() {
  const handlers = {}
  const order = []
  return {
    handlers,
    order,
    effect(fn) { return fn() },
    on(e, l) { handlers[e] = l; order.push(e); return () => {} },
    logger: { debug() {} },
  }
}

const ok = (content) => ({ kind: 'success', content })
const text = (t) => ({ type: 'text', text: t })

async function run(listener, result) {
  const captured = []
  const out = await listener({ name: 't', arguments: {} }, result, (d) => {
    captured.push(d)
    return d ?? result
  })
  return { out, captured }
}

console.log('=== A. 与下游插件共存：token-slim 修改后，下游拿到的 content 是否合法 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: true })
  const downstream = []
  // 模拟 save-token：先跑 token-slim，再跑一个观察者
  const composed = async (exec, result, next) => {
    const r1 = await h.handlers['tools/post-execute'](exec, result, (d1) => {
      // token-slim 的输出交给下游
      downstream.push(d1)
      return d1 ?? result
    })
    return r1
  }
  const { out } = await run(composed, ok([text('a   \n\n\n\nb')]))
  check('下游收到内容', Array.isArray(out.content), out)
  const textBlocks = out.content.filter((b) => b.type === 'text')
  check('文本块结构合法', textBlocks.every((b) => typeof b.text === 'string'), out.content)
}

console.log('\n=== B. token-slim 在下游时，收到的 content 可能是 value 形式 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false })
  // 上游插件可能以 value 而非 content 的形式 accept
  const { out, captured } = await run(h.handlers['tools/post-execute'], {
    kind: 'success',
    value: 'plain string with trailing spaces   ',
  })
  // value 是字符串，不是 ContentBlock 数组——slimContent 怎么处理？
  console.log('    captured:', JSON.stringify(captured[0]))
  const touched = captured[0] !== undefined
  if (touched) {
    const c = captured[0].content
    console.log('    输出 content 类型:', Array.isArray(c) ? '数组' : typeof c)
    const bad = Array.isArray(c) && c.some((b) => b === undefined || typeof b !== 'object')
    check('value 形式不被改坏', !bad, captured[0])
  } else {
    console.log('    插件跳过了 value 形式（透传）')
    check('value 形式透传不崩', true, true)
  }
}

console.log('\n=== C. annotate 头与下游压缩插件的相互影响 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: true, maxBlankRun: 2 })
  // token-slim 先加头，下游再压缩，头会不会被破坏/重复？
  const { out } = await run(h.handlers['tools/post-execute'], ok([text(Array(200).fill('a   ').join('\n\n\n\n') + '\n\n\n\nb   \n')]))
  const t = out.content.find((b) => b.type === 'text')?.text ?? ''
  const heads = (t.match(/token-slim:/g) ?? []).length
  check('注解头恰好一个', heads === 1, { heads, text: t.slice(0, 80) })
}

console.log('\n=== D. 同一会话反复调用：注解头会不会累积 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: true })
  // 模拟同一结果被后处理两次（例如缓存重放或插件重载）
  const raw = 'data   \n\n\n\n'
  const r1 = await run(h.handlers['tools/post-execute'], ok([text(raw)]))
  const first = r1.out.content.find((b) => b.type === 'text')?.text ?? ''
  const r2 = await run(h.handlers['tools/post-execute'], ok([text(first)]))
  const second = r2.out.content.find((b) => b.type === 'text')?.text ?? ''
  const heads1 = (first.match(/token-slim:/g) ?? []).length
  const heads2 = (second.match(/token-slim:/g) ?? []).length
  console.log(`    第一次: ${heads1} 个头, 第二次: ${heads2} 个头`)
  check('重复处理不叠加注解头', heads2 <= heads1, { first: first.slice(0, 60), second: second.slice(0, 60) })
}

console.log('\n=== E. 大结果的性能：10MB 文本不卡死 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: true })
  const big = 'x'.repeat(5 * 1024 * 1024) + '\n\n\n\n\n'.repeat(1000000)
  const t0 = Date.now()
  const { out } = await run(h.handlers['tools/post-execute'], ok([text(big)]))
  const ms = Date.now() - t0
  console.log(`    10MB 处理耗时 ${ms}ms`)
  check('10MB 在 3 秒内完成', ms < 3000, ms)
  const t = out.content[0].text
  // annotate 头在最前面，跳过它再比对正文
  const headerEnd = t.indexOf('\n')
  const body = headerEnd >= 0 ? t.slice(headerEnd + 1) : t
  const startsOk = body.startsWith('x'.repeat(1000))
  console.log(`    startsOk=${startsOk} tail=${JSON.stringify(t.slice(-10))} len=${t.length}`)
  check('大文本正文不变（只去尾部空行）', startsOk, { startsOk })
  check('尾部空行被压缩', !t.endsWith('\n\n\n'), t.slice(-20))
}

console.log('\n=== F. 非法 content 形状不抛错且不改坏 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false })
  const shapes = [
    { kind: 'success', content: 'plain string', expect: 'unchanged' },
    { kind: 'success', content: { type: 'text', text: 'obj not array   ' }, expect: 'unchanged' },
    { kind: 'success', content: [], expect: 'unchanged' },
    { kind: 'success', content: [null, undefined, text('ok   ')], expect: 'others kept' },
    { kind: 'success', content: [{ type: 'text' }], expect: 'unchanged' },
    { kind: 'success', content: [{ type: 'text', text: null }], expect: 'unchanged' },
  ]
  for (const s of shapes) {
    const { out, captured } = await run(h.handlers['tools/post-execute'], s)
    const touched = captured[0] !== undefined
    if (s.expect === 'unchanged') {
      check(`${JSON.stringify(s.content).slice(0, 28)} 透传不改`, !touched, captured[0])
    } else {
      // 混合数组：只有合法文本块被改，其余原样
      const same = out.content[0] === s.content[0] && out.content[1] === s.content[1]
      const slimmed = out.content[2] !== s.content[2]
      check(`混合数组: 非法项保留、文本项瘦身`, same && slimmed, out.content)
    }
  }
}

console.log(fails === 0 ? '\nALL PASS' : `\n${fails} FAILURE(S)`)
process.exit(fails === 0 ? 0 : 1)
