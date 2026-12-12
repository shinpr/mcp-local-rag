import type { AtomicTextRange } from '../chunker/index.js'

function directRowCells(row: Element): Element[] {
  return Array.from(row.children).filter((cell) => cell.tagName === 'TH' || cell.tagName === 'TD')
}

function hasSpanningCell(cells: readonly Element[]): boolean {
  return cells.some((cell) => {
    const rowSpan = Number.parseInt(cell.getAttribute('rowspan') ?? '1', 10)
    const columnSpan = Number.parseInt(cell.getAttribute('colspan') ?? '1', 10)
    return rowSpan !== 1 || columnSpan !== 1
  })
}

export function simpleTableRows(table: Element): Element[][] {
  const rows = Array.from(table.querySelectorAll('tr'))

  if (table.querySelector('table') || rows.length < 2) {
    return []
  }

  const rowCells = rows.map(directRowCells)
  const columnCount = rowCells[0]?.length ?? 0
  return columnCount > 0 &&
    rowCells.every((cells) => cells.length === columnCount && !hasSpanningCell(cells))
    ? rowCells
    : []
}

// A literal pipe in escaped text or inline code can shift the remaining columns.
function pipeCells(line: string): string[] {
  const trimmed = line.trim()
  if (
    !trimmed.includes('|') ||
    trimmed.includes('\\|') ||
    trimmed.includes('``') ||
    /^(?: {4}|\t)/.test(line)
  ) {
    return []
  }
  const parts = trimmed
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((cell) => cell.trim())
  return parts.some((part) => part.replace(/`[^`]*`/g, '').includes('`')) ? [] : parts
}

interface PipeBlock {
  start: number
  end: number
  lines: string[]
}

// Scan each run once, even if a malformed table contains many delimiter rows.
function* pipeBlocks(prose: string): Generator<PipeBlock> {
  let block: PipeBlock | undefined
  for (const match of prose.matchAll(/(?<![^\n])[^|\n]*\|[^\n]*/g)) {
    const start = match.index
    if (!block || start !== block.end + 1) {
      if (block) {
        yield block
      }
      block = { start, end: start, lines: [] }
    }
    block.lines.push(match[0])
    block.end = start + match[0].length
  }
  if (block) {
    yield block
  }
}

function labeledRows({ lines, start, end }: PipeBlock): string[] {
  const [first = '', second = '', ...body] = lines
  if (!body.length) {
    return []
  }
  const headers = pipeCells(first)
  const rule = pipeCells(second)
  if (
    headers.length < 2 ||
    headers.some((h) => !h) ||
    rule.length !== headers.length ||
    !rule.every((cell) => /^:?-{3,}:?$/.test(cell))
  ) {
    return []
  }
  // Assumed safety bound for repeating huge labels across tiny rows.
  if (first.length * body.length > 8 * (end - start)) {
    return []
  }
  const rows = body.map(pipeCells)
  if (rows.some((row) => row.length !== headers.length)) {
    return []
  }
  return rows.map((row) => row.map((value, i) => `${headers[i]}: ${value}`).join(' | '))
}

/** Keep one line per input line so citations still point to the original row. */
export function labelPipeTables(
  text: string,
  prose: string
): {
  content: string
  atomicRanges?: AtomicTextRange[]
} {
  const atomicRanges: AtomicTextRange[] = []
  let content = ''
  let cursor = 0
  for (const block of pipeBlocks(prose)) {
    const rows = labeledRows(block)
    if (!rows.length) {
      continue
    }
    content += `${text.slice(cursor, block.start)}\n`
    for (const row of rows) {
      content += '\n'
      const start = content.length
      content += row
      atomicRanges.push({ start, end: content.length })
    }
    cursor = block.end
  }
  content += text.slice(cursor)
  return {
    content,
    ...(atomicRanges.length ? { atomicRanges } : {}),
  }
}
