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

const ok = (content) => ({ isError: false, content })
const text = (t) => ({ type: 'text', text: t })

async function run(listener, result) {
  const inner = { kind: 'accept' }
  const out = await listener({ name: 't', arguments: {} }, result, () => inner)
  return { out, captured: out === inner ? [] : [out] }
}

console.log('=== A. 与下游插件共存：真实 cordis waterfall 组合 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: true })
  // Real waterfall: each listener receives (exec, result, next); next() runs
  // the rest of the chain; a listener returns its decision.
  const waterfall = (listeners, exec, result) => {
    const dispatch = (i) => {
      const cb = listeners[i]
      if (!cb) return Promise.resolve({ kind: 'accept' })
      return cb(exec, result, () => dispatch(i + 1))
    }
    return dispatch(0)
  }
  // token-slim is the outer listener here; the inner observer records what it
  // was given and returns accept. token-slim must return slimmed content.
  const seenInner = []
  const observer = async (exec, result, next) => { seenInner.push(result); return next() }
  // Enough waste for the annotation header to pay for itself.
  const big = 'a   \n' + '\n'.repeat(200) + 'b   \n' + 'x'.repeat(400) + '   \n'
  const out = await waterfall([h.handlers['tools/post-execute'], observer], { name: 't', arguments: {} }, ok([text(big)]))
  check('下游被调用', seenInner.length === 1, seenInner.length)
  check('返回内容合法', Array.isArray(out.content), out)
  const textBlocks = out.content.filter((b) => b.type === 'text')
  check('文本块结构合法', textBlocks.every((b) => typeof b.text === 'string'), out.content)
  check('确实被瘦身', out.content[0].text.length < big.length, out.content[0].text.length)
  // save-token-like outer listener calling next() sees token-slim's decision
  const outer = async (exec, result, next) => {
    const d = await next()
    if (d.kind !== 'accept') return d
    const c = d.content !== undefined ? d.content : result.content
    return { kind: 'accept', content: c.map((b) => b.type === 'text' ? { ...b, text: b.text + '<!--outer-->' } : b) }
  }
  const out2 = await waterfall([outer, h.handlers['tools/post-execute']], { name: 't', arguments: {} }, ok([text(big)]))
  check('外层插件看到 token-slim 的 decision', Array.isArray(out2.content) && /<!--outer-->/.test(out2.content[0].text), out2)
}

console.log('\n=== B. token-slim 收到 value 形式：不碰 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false })
  const result = { isError: false, content: [{ type: 'text', text: 'plain string with trailing spaces   ' }] }
  const inner = { kind: 'accept', value: 'plain string with trailing spaces   ' }
  const out = await h.handlers['tools/post-execute']({ name: 't', arguments: {} }, result, () => inner)
  check('value 决策原样返回', out === inner || out?.value === inner.value, out)
  const out2 = await h.handlers['tools/post-execute']({ name: 't', arguments: {} }, { isError: false, value: 'plain   ' }, () => ({ kind: 'accept' }))
  check('无 content 的 value 结果透传', out2.kind === 'accept', out2)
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
  // 输入要有足够浪费，否则注解头成本超过收益，改写会被放弃（out 变成 inner）
  const raw = 'data   \n' + '\n'.repeat(200) + 'body   \n' + 'x'.repeat(800) + '   \n'
  const r1 = await run(h.handlers['tools/post-execute'], ok([text(raw)]))
  const first = r1.out.content?.find((b) => b.type === 'text')?.text ?? raw
  const r2 = await run(h.handlers['tools/post-execute'], ok([text(first)]))
  // 已瘦身文本没有可省空间时插件会原样透传（out === inner，没有 content）
  const second = r2.out.content?.find((b) => b.type === 'text')?.text ?? first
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
    { isError: false, content: 'plain string', expect: 'unchanged' },
    { isError: false, content: { type: 'text', text: 'obj not array   ' }, expect: 'unchanged' },
    { isError: false, content: [], expect: 'unchanged' },
    { isError: false, content: [null, undefined, text('ok   ')], expect: 'others kept' },
    { isError: false, content: [{ type: 'text' }], expect: 'unchanged' },
    { isError: false, content: [{ type: 'text', text: null }], expect: 'unchanged' },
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
