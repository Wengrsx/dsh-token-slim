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
    .min(0)
    .default(2)
    .describe('Blank lines kept from a collapsed run. The removed count is recorded, so the total stays known.'),
  blankRunThreshold: z
    .number()
    .int()
    .min(1)
    .default(25)
    .describe('Only collapse runs at least this long, so the count marker always costs less than the lines it replaces.'),
  trimPerLine: z
    .boolean()
    .default(true)
    .describe('Drop trailing whitespace. Never applied to preserveTools, where it is content rather than padding.'),
  stripAnsi: z.boolean().default(true).describe('Strip ANSI escape sequences.'),
  annotate: z.boolean().default(true).describe('Add a one-line header stating bytes saved.'),
  lossless: z
    .boolean()
    .default(false)
    .describe('Strip ANSI and normalise CRLF only. Keeps every space and blank line exactly.'),
  preserveTools: z
    .array(z.string())
    .default(['read'])
    .describe('Tool names whose output is exact content (file bodies). Never rewritten: trailing whitespace and blank lines are data there.'),
})

const ANSI = /(?:\x1b\[[0-9;?]*[ -/]*[@-~])|(?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))|(?:\x1b[pX^_][^\x1b]*\x1b\\)/g

/** True when the text looks like a machine-parseable document (JSON or YAML),
 * where an inserted annotation line would corrupt the structure.
 *
 * JSON is solved by actual parsing. YAML has no cheap exact test, so the signal
 * has to be structural rather than textual: a `---` header, an indented child
 * line, or a `- ` list item. Plain `key: value` lines are deliberately not
 * enough — ordinary logs look exactly like that (`Error0: something failed`),
 * and treating them as YAML would skip the saving for the most common tool
 * output there is. Being conservative here means a YAML-ish log gets a header
 * (harmless for reading), while a real document never does. */
function looksStructured(text) {
  const t = text.trim()
  if (t.length === 0) return false
  if (t[0] === '{' || t[0] === '[') {
    try {
      JSON.parse(t)
      return true
    } catch {
      // Multi-line JSON Lines: every non-empty line is a complete JSON value.
      // Such output is meant to be parsed line by line, so a prepended header
      // would corrupt the first record exactly like it would a JSON document.
      const lines = t.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
      if (lines.length > 1 && lines.every((line) => {
        if (line[0] !== '{' && line[0] !== '[') return false
        try {
          JSON.parse(line)
          return true
        } catch {
          return false
        }
      })) return true
      return false
    }
  }
  const lines = t.split('\n')
  if (lines[0].trim() === '---') return true
  // YAML structural markers: a list item or an indented child line.
  // A list item alone is enough: `- item` lines are a valid YAML sequence, and
  // a flat sequence has no `key:` lines for the keyed check below to match.
  const hasListItem = lines.some((line) => /^[ \t]*-[ \t]+\S/.test(line))
  if (hasListItem) return true
  const hasIndent = lines.some((line) => /^[ \t]+\S/.test(line))
  if (!hasIndent) return false
  const nonEmpty = lines.map((line) => line.trim()).filter((line) => line.length > 0)
  const keyed = nonEmpty.filter((line) => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*:(\s|$)/.test(line)).length
  return keyed >= nonEmpty.length * 0.5
}

/**
 * Normalise line endings, optionally trim trailing whitespace, and collapse
 * long blank runs into a counted marker.
 *
 * Information is not thrown away:
 *
 * - A blank run at or above `threshold` becomes `maxBlankRun` blank lines plus
 *   a `[+N blank lines]` marker, so the original count stays recoverable. Runs
 *   below the threshold are left alone, because the marker would cost more than
 *   the lines it replaces.
 * - The marker is never inserted into a JSON document: a stray line would make
 *   the payload unparseable, which is worse than any saving.
 * - Trailing whitespace is trimmed only when `trim` is set. Console padding is
 *   not information, but file content is, which is why callers exclude
 *   content-bearing tools rather than relying on this flag.
 *
 * Every transform is a pure function of its input, so the same bytes always
 * produce the same output and the session prefix stays cacheable.
 */
function squeeze(text, { maxBlankRun, threshold, trim }) {
  const structured = looksStructured(text)
  const lines = text.split('\n')
  const out = []
  let blank = 0

  const flush = () => {
    if (blank === 0) return
    // "At least this long": a run exactly at the threshold is collapsed too.
    // keep is capped at blank, so a maxBlankRun larger than the run can never
    // produce a negative count or grow the text.
    const keep = Math.min(maxBlankRun, blank)
    if (structured || blank < threshold || keep === blank) {
      for (let i = 0; i < blank; i += 1) out.push('')
    } else {
      const removed = blank - keep
      for (let i = 0; i < keep; i += 1) out.push('')
      out.push(`[+${removed} blank lines]`)
    }
    blank = 0
  }

  for (const line of lines) {
    // CRLF always goes: a stray \r is a line-ending artefact, never content.
    const cleaned = trim ? line.replace(/[ \t\r]+$/g, '') : line.replace(/\r+$/g, '')
    if (cleaned.length === 0) {
      blank += 1
    } else {
      flush()
      out.push(cleaned)
    }
  }
  // A trailing blank run carries no information; the document ends there.
  return out.join('\n')
}

/** Build the annotation line whose claimed saving is the *net* saving of the
 * whole block, including the line's own bytes. Iterating to a fixed point
 * keeps the claim honest when the number of digits changes the header length. */
function annotationHeader(before, after) {
  let net = before - after
  for (let i = 0; i < 8; i += 1) {
    if (net <= 0) return undefined
    const pct = ((net / before) * 100).toFixed(0)
    const header = `\u2500\u2500\u2500 token-slim: ${net}B (${pct}%) \u2500\u2500\u2500\n`
    const measured = before - after - Buffer.byteLength(header, 'utf8')
    if (measured === net) return header
    net = measured
  }
  return undefined
}

/** Rewrite the text blocks of a content array, leaving every other block type
 * untouched. The caller has already established that `content` is an array. */
function slimContent(content, config, toolName) {
  const preserve = toolName !== undefined && config.preserveTools.includes(toolName)
  let touched = 0
  let savedBytes = 0
  const blocks = content.map((block) => {
    if (block === null || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') {
      return block
    }
    const before = Buffer.byteLength(block.text, 'utf8')
    if (before < config.minBytes) return block
    // `preserve` is checked first and short-circuits every transform: the
    // output of a content-bearing tool is data, and "never rewritten" has to
    // mean exactly that — not even the line-ending normalisation or ANSI
    // stripping that every other result gets.
    if (preserve) return block
    let text = block.text
    if (config.stripAnsi) text = text.replace(ANSI, '')
    if (config.lossless) {
      // Exact-content mode. Only line-ending artefacts and escape sequences
      // are removed: every trailing space and every blank line survives,
      // including a trailing newline, because the model may be inspecting this
      // text as data rather than reading it as a status report.
      text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    } else {
      text = squeeze(text, {
        maxBlankRun: config.maxBlankRun,
        threshold: config.blankRunThreshold,
        trim: config.trimPerLine,
      })
    }
    const after = Buffer.byteLength(text, 'utf8')
    if (before - after <= 0) return block
    // A JSON payload must stay parseable: the annotation header is a prefix line
    // and the blank-run marker is a line inside the document, either of which
    // turns `{...}` into a syntax error. Structured results get the byte saving
    // but no marker.
    const structured = looksStructured(text)
    // `lossless` promises only ANSI and line-ending removal, so it does not
    // prepend an annotation line either: a header is an added line, which is
    // exactly what lossless is meant to keep out.
    let header = ''
    if (config.annotate && !config.lossless && !structured) {
      header = annotationHeader(before, after)
      // The annotation's own bytes can outweigh a small saving. When no
      // self-consistent claim fits, the block is left untouched.
      if (header === undefined) return block
    }
    const candidate = header + text
    // The annotation itself costs bytes. A candidate is only shipped when the
    // whole block, header included, is strictly smaller than what came in.
    if (Buffer.byteLength(candidate, 'utf8') >= before) return block
    touched += 1
    savedBytes += before - Buffer.byteLength(candidate, 'utf8')
    // Keep every field the caller attached to the block (cache_control, id,
    // provider metadata); only the text changes.
    return { ...block, text: candidate }
  })
  return { blocks, touched, savedBytes }
}

export function apply(ctx, config) {
  const settings = Config.parse(config ?? {})
  if (!settings.enabled) return

  return ctx.effect(() => {
    const disposePost = ctx.on('tools/post-execute', async (exec, result, next) => {
      // Errors carry their own semantics and are never rewritten; a slimming
      // failure must never turn into a broken tool result. `tools/post-execute`
      // receives a ToolExecutionResult whose success flag is `isError: false` —
      // there is no `kind` field on it (that belongs to tool-result commands).
      if (!result || result.isError === true) return next()
      // Cordis' waterfall `next()` takes no arguments: the listener submits its
      // decision by returning it. Call downstream first, then rewrite the
      // accepted content it decided on.
      const decision = await next()
      try {
        if (decision?.kind !== 'accept') return decision
        // A downstream listener that replaces the canonical `value` wins; the
        // content it rendered is derived from that value, so leave it alone.
        if (decision.value !== undefined) return decision
        // Only the model-facing `content` projection is rewritten. The
        // canonical `value` on the same result stays untouched, and a result
        // without an array `content` is left alone: replacing it would change
        // the shape downstream consumers see.
        const content = decision.content !== undefined ? decision.content : result.content
        if (!Array.isArray(content)) return decision
        const toolName = typeof exec?.name === 'string' ? exec.name : undefined
        const { blocks, touched } = slimContent(content, settings, toolName)
        if (touched === 0) return decision
        return { ...decision, content: blocks }
      } catch {
        return decision
      }
    })
    return () => {
      disposePost?.()
    }
  })
}
