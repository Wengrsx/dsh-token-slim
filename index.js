import { z } from 'zod'

export const name = 'dsh-token-slim'
export const inject = ['tools']

export const Config = z.object({
  enabled: z.boolean().default(true).describe('Master switch.'),
  minBytes: z
    .number()
    .int()
    .min(0)
    .default(600)
    .describe('Skip results below this size; small results cost more to explain than to keep.'),
  maxBlankRun: z
    .number()
    .int()
    .min(1)
    .default(2)
    .describe('Collapse runs of blank lines longer than this into one.'),
  trimPerLine: z.boolean().default(true).describe('Drop trailing whitespace on every line.'),
  stripAnsi: z.boolean().default(true).describe('Strip ANSI escape sequences.'),
  annotate: z.boolean().default(true).describe('Add a one-line header stating bytes saved.'),
})

const ANSI = /(?:\x1b\[[0-9;?]*[ -/]*[@-~])|(?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))|(?:\x1b[pX^_][^\x1b]*\x1b\\)/g

/**
 * Collapse blank-line runs and drop per-line trailing whitespace.
 *
 * Windows tool output arrives with CRLF line endings, so the carriage return
 * sits at the end of every line and counts as trailing whitespace: trimming
 * only spaces and tabs would leave it behind and negate most of the saving.
 * The output is normalised to LF, which is what the model tokenises anyway.
 *
 * Both transforms are pure functions of the input text: the same bytes always
 * produce the same output. That determinism is what keeps the rewritten result
 * stable in the session history, so the prefix cache keeps hitting.
 */
function squeeze(text, maxBlankRun) {
  const lines = text.split('\n')
  const out = []
  let blank = 0
  for (const line of lines) {
    const trimmed = line.replace(/[ \t\r]+$/g, '')
    if (trimmed.length === 0) {
      blank += 1
      if (blank <= maxBlankRun) out.push('')
    } else {
      blank = 0
      out.push(trimmed)
    }
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  return out.join('\n')
}

/** Rewrite text blocks in an array-form content. Non-array content is passed
 * through untouched: rewriting it would change the result's shape, and a
 * downstream consumer expecting the original form would break. */
function slimContent(content, config) {
  if (!Array.isArray(content)) {
    return { blocks: content, touched: 0, savedBytes: 0 }
  }
  let touched = 0
  let savedBytes = 0
  const blocks = content.map((block) => {
    if (block === null || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') {
      return block
    }
    const before = Buffer.byteLength(block.text, 'utf8')
    if (before < config.minBytes) return block
    let text = block.text
    if (config.stripAnsi) text = text.replace(ANSI, '')
    if (config.trimPerLine || config.maxBlankRun > 0) text = squeeze(text, config.maxBlankRun)
    const after = Buffer.byteLength(text, 'utf8')
    const saved = before - after
    if (saved <= 0) return block
    const pct = ((saved / before) * 100).toFixed(0)
    const header = config.annotate ? `\u2500\u2500\u2500 token-slim: ${saved}B (${pct}%) \u2500\u2500\u2500\n` : ''
    const candidate = header + text
    // The annotation itself costs bytes. On a result whose saving is smaller
    // than the header, sending the annotated form would be a net growth —
    // keep the original instead. A candidate is only shipped when the whole
    // block, header included, is strictly smaller than what came in.
    if (Buffer.byteLength(candidate, 'utf8') >= before) return block
    touched += 1
    savedBytes += before - Buffer.byteLength(candidate, 'utf8')
    return { type: 'text', text: candidate }
  })
  return { blocks, touched, savedBytes }
}

export function apply(ctx, config) {
  const settings = Config.parse(config ?? {})
  if (!settings.enabled) return

  return ctx.effect(() => {
    const disposePost = ctx.on('tools/post-execute', async (exec, result, next) => {
      // Errors carry their own semantics and are never rewritten; a slimming
      // failure must never turn into a broken tool result.
      if (!result || result.kind !== 'success') return next()
      try {
        const content = result.content ?? result.value
        if (content === undefined || content === null) return next()
        const { blocks, touched } = slimContent(content, settings)
        if (touched === 0) return next()
        return next({ kind: 'accept', content: blocks })
      } catch {
        return next()
      }
    })
    return () => {
      disposePost?.()
    }
  })
}
