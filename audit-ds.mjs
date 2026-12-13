// Independent audit: does the plugin preserve model knowledge and cache safety?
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
async function drive(h, result) {
  const captured = []
  const decision = await h.handlers['tools/post-execute'](
    { name: 't', arguments: {} }, result,
    (d) => { captured.push(d); return d ?? result },
  )
  return { decision, captured, touched: captured[0] !== undefined }
}

console.log('=== A. value 形式的成功结果会不会被改形状 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false })
  // value 是 JSON 值（这里恰好是 {type:'text',text} 形状的数组）。
  // 契约里 content 与 value 互斥，改写后若返回 content，语义就变了。
  const valueResult = {
    kind: 'success',
    value: [{ type: 'text', text: 'payload with trailing   \n\n\n\nmore' }],
  }
  const { decision, touched } = await drive(h, valueResult)
  console.log('    是否改写:', touched, ' 返回字段:', decision && Object.keys(decision).join(','))
  check('value 形式不被转换（形状保持）', !touched, decision)
}

console.log('\n=== B. trimPerLine:false 是否真的生效 ===')
{
  const h = ctx()
  // 关掉行尾 trim，但 maxBlankRun 用默认 2（>0），看 squeeze 是否仍被调用
  apply(h, { enabled: true, minBytes: 0, annotate: false, trimPerLine: false, maxBlankRun: 2 })
  const raw = 'keep-me   \nplain\n\n\n\nnext\n'
  const { decision, touched } = await drive(h, { kind: 'success', content: [{ type: 'text', text: raw }] })
  const out = decision?.content?.[0]?.text ?? raw
  console.log('    输出:', JSON.stringify(out))
  check('trimPerLine:false 时行尾空格保留', out.includes('keep-me   '), out)
}

console.log('\n=== C. 空行压缩是否可逆（模型还能数清空行吗）===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false, maxBlankRun: 2 })
  const raw = 'a\n\n\n\n\n\n\nb'  // 6 个空行
  const { decision } = await drive(h, { kind: 'success', content: [{ type: 'text', text: raw }] })
  const out = decision?.content?.[0]?.text ?? raw
  const blanks = (out.match(/\n/g) ?? []).length - 1
  console.log(`    原 6 空行 -> 输出 ${blanks} 空行`)
  check('空行数量信息真的丢了（这是设计取舍，需文档说明）', blanks < 6, blanks)
}

console.log('\n=== D. 行尾空白信息丢失：模型无法判断文件是否有尾随空格 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: false })
  // 场景：模型用 read 工具检查「这个文件有没有行尾空格」
  const fileContent = 'line1   \nline2\t\n'
  const { decision } = await drive(h, { kind: 'success', content: [{ type: 'text', text: fileContent }] })
  const out = decision?.content?.[0]?.text ?? fileContent
  console.log('    模型看到:', JSON.stringify(out))
  check('该信息不可恢复（设计取舍，需文档说明）', !out.includes('line1   '), out)
}

console.log('\n=== E. 幂等性：同一内容处理两次是否稳定（缓存命脉）===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0, annotate: true })
  const raw = 'data   \n\n\n\n\n\n\n' + 'x'.repeat(500) + '\n'
  const r1 = await drive(h, { kind: 'success', content: [{ type: 'text', text: raw }] })
  const once = r1.decision?.content?.[0]?.text ?? raw
  const r2 = await drive(h, { kind: 'success', content: [{ type: 'text', text: once }] })
  const twice = r2.decision?.content?.[0]?.text ?? once
  console.log('    第一次长度:', once.length, ' 第二次:', twice.length)
  check('二次处理不再变化（幂等）', once === twice, { once: once.slice(0, 30), twice: twice.slice(0, 30) })
}

console.log('\n=== F. 只注册监听器，不动工具表（缓存安全）===')
{
  const h = ctx()
  apply(h, { enabled: true })
  check('注册面只有 post-execute', Object.keys(h.handlers).join(',') === 'tools/post-execute', Object.keys(h.handlers))
}

console.log('\n=== G. 错误结果与非文本块 ===')
{
  const h = ctx()
  apply(h, { enabled: true, minBytes: 0 })
  const err = { kind: 'error', message: 'boom   \n\n\n' }
  const { touched } = await drive(h, err)
  check('error 不碰', !touched)
  const img = { type: 'image', url: 'x' }
  const { decision } = await drive(h, { kind: 'success', content: [img, { type: 'text', text: 'a   \n'.repeat(300) }] })
  check('image 原引用保留', decision.content[0] === img, 'identity')
}

console.log(fails === 0 ? '\nALL PASS' : `\n${fails} FAILURE(S)`)
process.exit(fails === 0 ? 0 : 1)
