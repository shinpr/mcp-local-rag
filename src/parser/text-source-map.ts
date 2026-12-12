import type { AtomicTextRange } from '../chunker/index.js'
import type { HeadingAnchor, SourceMap } from '../utils/source-context.js'
import { labelPipeTables } from './table-rows.js'

/**
 * Regex source for the start of a line. Lines end only at LF, as in `lineStarts`: the `m` flag
 * would also start lines after CR, U+2028 and U+2029, from where `[^\n]` rescans the rest of
 * the LF line (quadratic).
 */
const LINE_START = String.raw`(?<![^\n])`

/** Regex source for the end of a line, before the CR of a CRLF ending. */
const LINE_END = String.raw`(?=\r?(?:\n|$))`

const FRONTMATTER_OPENING = /^---\r?\n/
const FRONTMATTER_CLOSING = /^(?:---|\.\.\.)[ \t]*$/

/** The fence run is captured in a lookahead so shorter runs are never retried (quadratic). */
const FENCED_CODE = new RegExp(
  String.raw`${LINE_START} {0,3}(?=(\`{3,}|~{3,}))\1[^\n]*\n[\s\S]*?(?:${LINE_START} {0,3}\1[~\`]*[ \t]*${LINE_END}|(?![\s\S]))`,
  'g'
)

/** ATX (groups 1-2) or setext (groups 3-4) heading; setext text cannot be a blank CRLF line's CR. */
const HEADING = new RegExp(
  String.raw`${LINE_START} {0,3}(#{1,6})(?:[\t ]+|${LINE_END})([^\n]*?)${LINE_END}|${LINE_START}([^\n]*[^\n\r])\r?\n {0,3}(=+|-+)[ \t]*${LINE_END}`,
  'g'
)

/**
 * The leading YAML frontmatter block: `content` holds the lines between the delimiters and
 * `length` runs through the closing `---` or `...` line. Scanned line by line, since a regex
 * repeating once per line overflows V8's backtracking stack on long unclosed blocks.
 */
export function yamlFrontmatter(text: string): { content: string; length: number } | undefined {
  const opening = FRONTMATTER_OPENING.exec(text)
  if (!opening) {
    return undefined
  }

  const contentStart = opening[0].length
  let lineStart = contentStart
  let newline = text.indexOf('\n', lineStart)
  while (newline !== -1) {
    if (FRONTMATTER_CLOSING.test(text.slice(lineStart, newline).replace(/\r$/, ''))) {
      return { content: text.slice(contentStart, lineStart), length: newline + 1 }
    }
    lineStart = newline + 1
    newline = text.indexOf('\n', lineStart)
  }
  return FRONTMATTER_CLOSING.test(text.slice(lineStart))
    ? { content: text.slice(contentStart, lineStart), length: text.length }
    : undefined
}

function blankExceptNewlines(block: string): string {
  return block.replace(/[^\n]/g, ' ')
}

/** Drops a closing `#` run that follows whitespace; scanned by hand since a regex backtracks quadratically. */
function withoutClosingHashes(text: string): string {
  const trimmed = text.trimEnd()
  let end = trimmed.length
  while (end > 0 && trimmed[end - 1] === '#') {
    end--
  }
  const hasClosingSequence = end < trimmed.length && end > 0 && /\s/.test(trimmed[end - 1] ?? '')
  return hasClosingSequence ? trimmed.slice(0, end) : trimmed
}

function markdownProse(text: string): string {
  // Replace excluded blocks with spaces to retain exact source offsets.
  const frontmatterLength = yamlFrontmatter(text)?.length ?? 0
  return (
    blankExceptNewlines(text.slice(0, frontmatterLength)) + text.slice(frontmatterLength)
  ).replace(FENCED_CODE, blankExceptNewlines)
}

/** Markdown headings outside fenced code and YAML frontmatter. */
export function markdownHeadings(text: string): HeadingAnchor[] {
  const prose = markdownProse(text)
  const headings: HeadingAnchor[] = []
  for (const match of prose.matchAll(HEADING)) {
    const atx = match[1]
    const title = atx ? withoutClosingHashes(match[2] ?? '').trim() : (match[3] ?? '').trim()
    const setextLevel = match[4]?.startsWith('=') ? 1 : 2
    const blockSyntax = /^(?:>|[-+*]\s|\d+[.)]\s|[-*_]+$)/.test(title)
    if (title && !/^ {4}/.test(match[0]) && (atx || !blockSyntax)) {
      headings.push({
        offset: match.index,
        level: atx ? atx.length : setextLevel,
        text: title,
      })
    }
  }
  return headings
}

export function textSourceMap(text: string, markdown: boolean): SourceMap {
  const lineStarts = [0]
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      lineStarts.push(i + 1)
    }
  }
  return { headings: markdown ? markdownHeadings(text) : [], lineStarts }
}

export function markdownBody(text: string): {
  content: string
  sourceMap: SourceMap
  atomicRanges?: AtomicTextRange[]
} {
  const body = text.includes('|') ? labelPipeTables(text, markdownProse(text)) : { content: text }
  return { ...body, sourceMap: textSourceMap(body.content, true) }
}
