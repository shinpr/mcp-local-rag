// The `.perf.test.ts` suffix keeps these wall-clock checks out of `pnpm test` and CI;
// run `pnpm run test:perf`.

import { describe, expect, it } from 'vitest'
import { textSourceMap } from '../text-source-map.js'

/** Assumed budget: these inputs take about 1 ms in linear time and seconds when backtracking. */
const BUDGET_MS = 100

describe('textSourceMap performance', () => {
  it.each([
    ['a backtick run with no newline', '`'.repeat(100_000)],
    [
      'a heading with a long # run before other text',
      `# a${' '.repeat(50_000)}${'#'.repeat(50_000)}x\n`,
    ],
    ['carriage returns inside a line', 'a\r'.repeat(50_000)],
    ['line separators inside a line', 'a\u2028'.repeat(50_000)],
    ['fence lines ending in carriage returns', '```\r'.repeat(25_000)],
  ])('stays within the budget on %s', (_name, text) => {
    const start = performance.now()
    textSourceMap(text, true)
    const elapsed = performance.now() - start

    expect(elapsed).toBeLessThan(BUDGET_MS)
  })
})
