// The `.perf.test.ts` suffix keeps these wall-clock checks out of `pnpm test` and CI;
// run `pnpm run test:perf`.

import { describe, expect, it } from 'vitest'
import { extractMarkdownTitle } from '../title-extractor.js'

/** Assumed budget: these inputs take about 1 ms in linear time and seconds when backtracking. */
const BUDGET_MS = 100

describe('extractMarkdownTitle performance', () => {
  it.each([
    // Cubic backtracking takes seconds at 3,000 characters; more would stall a regressed run.
    ['whitespace after an empty title key', `---\ntitle:${' '.repeat(3_000)}\n`],
    ['whitespace after a title value', `---\ntitle: x${' '.repeat(100_000)}\n`],
    ['title lines without a closing delimiter', `---\n${'title: x\n'.repeat(100_000)}`],
  ])('stays within the budget on %s', (_name, text) => {
    const start = performance.now()
    const result = extractMarkdownTitle(text, 'notes.md')
    const elapsed = performance.now() - start

    expect(elapsed).toBeLessThan(BUDGET_MS)
    expect(result.source).toBe('filename')
  })
})
