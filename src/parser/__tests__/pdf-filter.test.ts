// PDF Filter Unit Test

import { describe, expect, it, vi } from 'vitest'
import { splitIntoSentenceUnits } from '../../chunker/sentence-splitter.js'
import {
  detectBlockAttributeCandidates,
  detectSentencePatterns,
  type EmbedderInterface,
  filterPageBoundaryLayouts,
  type PageData,
} from '../pdf-filter.js'

/** A layout bounding box, as `[x0, y0, x1, y1]`. */
function bbox(x0: number, y0: number, x1: number, y1: number): [number, number, number, number] {
  return [x0, y0, x1, y1]
}

describe('pdf-filter', () => {
  // ============================================
  // Sentence-Level Header/Footer Detection Tests
  // ============================================

  describe('detectSentencePatterns', () => {
    // Helper: Create mock embedder
    const createMockEmbedder = (embeddings: number[][]): EmbedderInterface => ({
      embedBatch: vi.fn().mockResolvedValue(embeddings),
    })

    // Helper: Create pages with sentences
    const createPagesWithSentences = (sentences: string[][]): PageData[] =>
      sentences.map((pageSentences, i) => ({
        pageNum: i + 1,
        items: pageSentences.map((text, j) => ({
          text,
          x: 0,
          y: 800 - j * 20, // Top to bottom
          fontSize: 12,
          hasEOL: true,
        })),
      }))

    it('should return no patterns when pages < minPages', async () => {
      const pages = createPagesWithSentences([['Page 1 content.']])
      const embedder = createMockEmbedder([])

      const result = await detectSentencePatterns(pages, embedder)

      expect(result.removeFirstSentence).toBe(false)
      expect(result.removeLastSentence).toBe(false)
      expect(embedder.embedBatch).not.toHaveBeenCalled()
    })

    it('should detect header when first sentences are similar', async () => {
      // 5 pages with similar first sentences (header pattern)
      const pages = createPagesWithSentences([
        ['Chapter 1 - Introduction.', 'Content A.'],
        ['Chapter 2 - Background.', 'Content B.'],
        ['Chapter 3 - Methods.', 'Content C.'],
        ['Chapter 4 - Results.', 'Content D.'],
        ['Chapter 5 - Discussion.', 'Content E.'],
      ])

      // Similar embeddings for first sentences (similarity > 0.85)
      const embedder = createMockEmbedder([
        [1, 0, 0],
        [0.99, 0.1, 0],
        [0.98, 0.15, 0],
        [0.97, 0.2, 0],
        [0.96, 0.25, 0],
      ])

      const result = await detectSentencePatterns(pages, embedder, { minPages: 3 })

      expect(result.removeFirstSentence).toBe(true)
      expect(result.headerSimilarity).toBeGreaterThan(0.85)
    })

    it('should detect footer when last sentences are similar', async () => {
      // 5 pages with similar last sentences (footer pattern like "Page X of Y")
      const pages = createPagesWithSentences([
        ['Content A.', 'Page 1 of 5.'],
        ['Content B.', 'Page 2 of 5.'],
        ['Content C.', 'Page 3 of 5.'],
        ['Content D.', 'Page 4 of 5.'],
        ['Content E.', 'Page 5 of 5.'],
      ])

      // Mock: first call for headers (dissimilar), second call for footers (similar)
      const embedder: EmbedderInterface = {
        embedBatch: vi
          .fn()
          .mockResolvedValueOnce([
            // First sentences - dissimilar
            [1, 0, 0],
            [0, 1, 0],
            [0, 0, 1],
            [0.5, 0.5, 0],
            [0.3, 0.3, 0.3],
          ])
          .mockResolvedValueOnce([
            // Last sentences - similar (page numbers)
            [1, 0, 0],
            [0.99, 0.1, 0],
            [0.98, 0.15, 0],
            [0.97, 0.2, 0],
            [0.96, 0.25, 0],
          ]),
      }

      const result = await detectSentencePatterns(pages, embedder, { minPages: 3 })

      expect(result.removeFirstSentence).toBe(false)
      expect(result.removeLastSentence).toBe(true)
      expect(result.footerSimilarity).toBeGreaterThan(0.85)
    })

    it('should not detect patterns when sentences are dissimilar', async () => {
      const pages = createPagesWithSentences([
        ['Unique intro 1.', 'Content A.', 'Unique outro 1.'],
        ['Unique intro 2.', 'Content B.', 'Unique outro 2.'],
        ['Unique intro 3.', 'Content C.', 'Unique outro 3.'],
      ])

      // Dissimilar embeddings (similarity < 0.85)
      const embedder: EmbedderInterface = {
        embedBatch: vi.fn().mockResolvedValue([
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ]),
      }

      const result = await detectSentencePatterns(pages, embedder, { minPages: 3 })

      expect(result.removeFirstSentence).toBe(false)
      expect(result.removeLastSentence).toBe(false)
    })

    it('should use custom similarity threshold', async () => {
      const pages = createPagesWithSentences([
        ['Header A.', 'Content.'],
        ['Header B.', 'Content.'],
        ['Header C.', 'Content.'],
      ])

      // Embeddings with similarity ~0.7 (below default 0.85, above custom 0.5)
      const embedder = createMockEmbedder([
        [1, 0, 0],
        [0.7, 0.7, 0],
        [0.7, 0, 0.7],
      ])

      const resultDefault = await detectSentencePatterns(pages, embedder, { minPages: 3 })
      expect(resultDefault.removeFirstSentence).toBe(false)

      // Reset mock
      vi.mocked(embedder.embedBatch).mockClear()

      const resultCustom = await detectSentencePatterns(pages, embedder, {
        minPages: 3,
        similarityThreshold: 0.5,
      })
      expect(resultCustom.removeFirstSentence).toBe(true)
    })

    // ============================================
    // Median Pairwise Similarity Tests
    // ============================================

    it('should use median similarity (odd number of pairs)', async () => {
      // 3 pages = 3 pairwise comparisons (odd)
      // Pairs: (0,1), (0,2), (1,2)
      const pages = createPagesWithSentences([
        ['Header A.', 'Content A.'],
        ['Header B.', 'Content B.'],
        ['Header C.', 'Content C.'],
      ])

      // Embeddings designed to produce specific similarities:
      // (0,1): [1,0,0]·[0,1,0] = 0 (low outlier)
      // (0,2): [1,0,0]·[0.95,0.31,0] ≈ 0.95 (high)
      // (1,2): [0,1,0]·[0.95,0.31,0] ≈ 0.31 (median)
      // Sorted: [0, 0.31, 0.95] → median = 0.31 (below threshold)
      const embedder = createMockEmbedder([
        [1, 0, 0],
        [0, 1, 0],
        [0.95, 0.31, 0],
      ])

      const result = await detectSentencePatterns(pages, embedder, { minPages: 3 })

      // Median 0.31 < 0.85, so no header detected
      expect(result.removeFirstSentence).toBe(false)
      expect(result.headerSimilarity).toBeLessThan(0.85)
    })

    it('should be robust to outliers using median', async () => {
      // 5 pages = 10 pairwise comparisons
      // With one outlier page, mean would be dragged down
      // But median should remain high
      const pages = createPagesWithSentences([
        ['Chapter 1.', 'Content A.'],
        ['Chapter 2.', 'Content B.'],
        ['Different Title.', 'Content C.'], // Outlier
        ['Chapter 4.', 'Content D.'],
        ['Chapter 5.', 'Content E.'],
      ])

      // 4 similar embeddings + 1 outlier
      // Most pairs (6 out of 10) will have high similarity
      // Outlier pairs (4 out of 10) will have low similarity
      // Median should still be high enough to detect pattern
      const embedder = createMockEmbedder([
        [1, 0, 0],
        [0.99, 0.1, 0],
        [0, 0, 1], // Outlier - orthogonal to others
        [0.98, 0.15, 0],
        [0.97, 0.2, 0],
      ])

      const result = await detectSentencePatterns(pages, embedder, { minPages: 3 })

      // Despite outlier, median of majority similar pairs should be high
      expect(result.removeFirstSentence).toBe(true)
    })

    // ============================================
    // Boosted Threshold with Block Hints Tests
    // ============================================

    describe('boosted threshold with block hints', () => {
      it('should use boosted threshold when block hints match', async () => {
        // Pages where first sentence Y=800 matches headerCandidateYs
        const pages: PageData[] = Array.from({ length: 5 }, (_, i) => ({
          pageNum: i + 1,
          items: [
            { text: `Header ${i + 1}.`, x: 0, y: 800, fontSize: 12, hasEOL: true },
            { text: `Content ${i + 1}.`, x: 0, y: 400, fontSize: 12, hasEOL: true },
          ],
        }))

        // Embeddings with similarity ~0.78 (below 0.85 but above 0.75)
        const embedder = createMockEmbedder([
          [1, 0, 0],
          [0.78, 0.63, 0],
          [0.78, 0, 0.63],
          [0.78, 0.44, 0.44],
          [0.78, -0.31, 0.54],
        ])

        const blockHints = {
          medianFontSize: 12,
          headerCandidateYs: new Set([800]),
          footerCandidateYs: new Set<number>(),
        }

        const result = await detectSentencePatterns(pages, embedder, {
          minPages: 3,
          blockHints,
          boostedThreshold: 0.75,
        })

        // 0.78 >= 0.75 (boosted threshold) -> should detect header
        expect(result.removeFirstSentence).toBe(true)
      })

      it('should use standard threshold when no block hints provided', async () => {
        // Same pages as above
        const pages: PageData[] = Array.from({ length: 5 }, (_, i) => ({
          pageNum: i + 1,
          items: [
            { text: `Header ${i + 1}.`, x: 0, y: 800, fontSize: 12, hasEOL: true },
            { text: `Content ${i + 1}.`, x: 0, y: 400, fontSize: 12, hasEOL: true },
          ],
        }))

        // Same embeddings with similarity ~0.78
        const embedder = createMockEmbedder([
          [1, 0, 0],
          [0.78, 0.63, 0],
          [0.78, 0, 0.63],
          [0.78, 0.44, 0.44],
          [0.78, -0.31, 0.54],
        ])

        const result = await detectSentencePatterns(pages, embedder, {
          minPages: 3,
          // No blockHints
        })

        // 0.78 < 0.85 (standard threshold) -> should NOT detect header
        expect(result.removeFirstSentence).toBe(false)
      })
    })
  })

  // ============================================
  // Block Attribute Pre-filter Tests
  // ============================================

  describe('detectBlockAttributeCandidates', () => {
    it('should identify small font at extreme Y as header candidate', () => {
      // 5 pages: multiple body items (fontSize=12) to ensure median=12, + header item (fontSize=6, y=750)
      const pages: PageData[] = Array.from({ length: 5 }, (_, i) => ({
        pageNum: i + 1,
        items: [
          { text: `Header ${i + 1}`, x: 0, y: 750, fontSize: 6, hasEOL: true },
          { text: `Body A ${i + 1}.`, x: 0, y: 500, fontSize: 12, hasEOL: true },
          { text: `Body B ${i + 1}.`, x: 0, y: 400, fontSize: 12, hasEOL: true },
          { text: `Body C ${i + 1}.`, x: 0, y: 300, fontSize: 12, hasEOL: true },
        ],
      }))

      const result = detectBlockAttributeCandidates(pages, { minPages: 3 })

      expect(result.headerCandidateYs).toContain(750)
      expect(result.medianFontSize).toBe(12)
    })

    it('should not identify normal font at extreme Y as candidate', () => {
      // 5 pages: body items (fontSize=12, y=400) + items at extreme Y with normal fontSize=12
      const pages: PageData[] = Array.from({ length: 5 }, (_, i) => ({
        pageNum: i + 1,
        items: [
          { text: `Top ${i + 1}`, x: 0, y: 750, fontSize: 12, hasEOL: true },
          { text: `Body ${i + 1}.`, x: 0, y: 400, fontSize: 12, hasEOL: true },
        ],
      }))

      const result = detectBlockAttributeCandidates(pages, { minPages: 3 })

      // Normal font size should not be identified as candidate
      expect(result.headerCandidateYs.size).toBe(0)
    })

    it('should not identify small font at center Y as candidate', () => {
      // 5 pages: body items at various Y positions + small font at center y=400
      // maxY=800, so center (y=400) is neither top 10% (>720) nor bottom 10% (<80)
      const pages: PageData[] = Array.from({ length: 5 }, (_, i) => ({
        pageNum: i + 1,
        items: [
          { text: `Top ${i + 1}.`, x: 0, y: 800, fontSize: 12, hasEOL: true },
          { text: `Small center ${i + 1}`, x: 0, y: 400, fontSize: 6, hasEOL: true },
          { text: `Bottom ${i + 1}.`, x: 0, y: 200, fontSize: 12, hasEOL: true },
        ],
      }))

      const result = detectBlockAttributeCandidates(pages, { minPages: 3 })

      // Center Y should not be header or footer candidate
      expect(result.headerCandidateYs.size).toBe(0)
      expect(result.footerCandidateYs.size).toBe(0)
    })

    it('should return empty hints for pages with no items', () => {
      const pages: PageData[] = Array.from({ length: 3 }, (_, i) => ({
        pageNum: i + 1,
        items: [],
      }))

      const result = detectBlockAttributeCandidates(pages, { minPages: 3 })

      expect(result.medianFontSize).toBe(0)
      expect(result.headerCandidateYs.size).toBe(0)
      expect(result.footerCandidateYs.size).toBe(0)
    })
  })

  describe('filterPageBoundaryLayouts', () => {
    it('preserves native block order with exact fragment ranges', async () => {
      const pages: PageData[] = [
        {
          pageNum: 1,
          pageHeight: 800,
          items: [
            {
              text: 'Heading',
              x: 40,
              y: 760,
              fontSize: 24,
              hasEOL: true,
              blockOrdinal: 0,
              lineOrdinal: 0,
              bbox: [40, 20, 560, 50],
            },
            {
              text: 'Left one',
              x: 40,
              y: 700,
              fontSize: 12,
              hasEOL: true,
              blockOrdinal: 1,
              lineOrdinal: 0,
              bbox: [40, 80, 250, 100],
            },
            {
              text: 'Left two',
              x: 40,
              y: 660,
              fontSize: 12,
              hasEOL: true,
              blockOrdinal: 1,
              lineOrdinal: 1,
              bbox: [40, 120, 250, 140],
            },
            {
              text: 'Right one',
              x: 320,
              y: 700,
              fontSize: 12,
              hasEOL: true,
              blockOrdinal: 2,
              lineOrdinal: 0,
              bbox: [320, 80, 560, 100],
            },
            {
              text: 'Right two',
              x: 320,
              y: 660,
              fontSize: 12,
              hasEOL: true,
              blockOrdinal: 2,
              lineOrdinal: 1,
              bbox: [320, 120, 560, 140],
            },
          ],
        },
      ]
      const embedder: EmbedderInterface = { embedBatch: vi.fn() }

      const [layout] = await filterPageBoundaryLayouts(pages, embedder)

      expect(layout?.text).toBe('Heading\nLeft one Left two\nRight one Right two')
      expect(layout?.textFragments.map((fragment) => fragment.text)).toEqual([
        'Heading',
        'Left one',
        'Left two',
        'Right one',
        'Right two',
      ])
      expect(
        layout?.textFragments.map((fragment) =>
          layout.text.slice(fragment.pageTextStart, fragment.pageTextEnd)
        )
      ).toEqual(layout?.textFragments.map((fragment) => fragment.text))
      expect(layout?.textFragments[2]).toMatchObject({
        pageNum: 1,
        blockOrdinal: 1,
        lineOrdinal: 1,
        fragmentOrdinal: 0,
        bbox: [40, 120, 250, 140],
      })
      expect(embedder.embedBatch).not.toHaveBeenCalled()
    })

    it('uses supplied item order for fixtures without native ordinals', async () => {
      const pages: PageData[] = [
        {
          pageNum: 1,
          items: [
            { text: 'Source first', x: 200, y: 100, fontSize: 12, hasEOL: true },
            { text: 'Source second', x: 20, y: 780, fontSize: 12, hasEOL: true },
          ],
        },
      ]

      const [layout] = await filterPageBoundaryLayouts(pages, { embedBatch: vi.fn() })

      expect(layout?.text).toBe('Source first\nSource second')
      expect(layout?.textFragments.map((fragment) => fragment.text)).toEqual([
        'Source first',
        'Source second',
      ])
    })

    it('removes detected boundaries while ranges still slice the filtered page text', async () => {
      const pages: PageData[] = Array.from({ length: 3 }, (_, pageIndex) => ({
        pageNum: pageIndex + 1,
        items: [
          {
            text: `Header ${pageIndex + 1}.`,
            x: 0,
            y: 800,
            fontSize: 12,
            hasEOL: true,
            blockOrdinal: 0,
            lineOrdinal: 0,
            bbox: bbox(0, 0, 100, 20),
          },
          {
            text: `Body ${pageIndex + 1}.`,
            x: 0,
            y: 760,
            fontSize: 12,
            hasEOL: true,
            blockOrdinal: 1,
            lineOrdinal: 0,
            bbox: bbox(0, 40, 100, 60),
          },
        ],
      }))
      const embedder: EmbedderInterface = {
        embedBatch: vi
          .fn()
          .mockResolvedValueOnce([
            [1, 0],
            [0.99, 0.01],
            [0.98, 0.02],
          ])
          .mockResolvedValueOnce([
            [1, 0],
            [0, 1],
            [-1, 0],
          ]),
      }

      const layouts = await filterPageBoundaryLayouts(pages, embedder, { minPages: 3 })

      expect(layouts.map((layout) => layout.text)).toEqual(['Body 1.', 'Body 2.', 'Body 3.'])
      for (const layout of layouts) {
        expect(layout.textFragments).toHaveLength(1)
        const [fragment] = layout.textFragments
        expect(fragment?.text).toBe(layout.text.slice(fragment.pageTextStart, fragment.pageTextEnd))
        expect(fragment).toMatchObject({ blockOrdinal: 1, lineOrdinal: 0 })
      }
    })

    it('removes only a repeated same-baseline header span and preserves body sentence units', async () => {
      const pages: PageData[] = Array.from({ length: 3 }, (_, pageIndex) => ({
        pageNum: pageIndex + 1,
        pageHeight: 800,
        items: [
          {
            text: 'Repeated Header.',
            x: 0,
            y: 790,
            fontSize: 6,
            hasEOL: true,
            blockOrdinal: 0,
            lineOrdinal: 0,
            bbox: bbox(0, 0, 100, 12),
          },
          {
            text: 'The body passage begins on the same baseline as the header',
            x: 120,
            y: 790,
            fontSize: 12,
            hasEOL: true,
            blockOrdinal: 1,
            lineOrdinal: 0,
            bbox: bbox(120, 0, 360, 20),
          },
          {
            text: 'and continues as one complete sentence across the next visual line.',
            x: 120,
            y: 760,
            fontSize: 12,
            hasEOL: true,
            blockOrdinal: 1,
            lineOrdinal: 1,
            bbox: bbox(120, 30, 360, 50),
          },
          {
            text: `Printed Page ${pageIndex + 1}.`,
            x: 0,
            y: 10,
            fontSize: 6,
            hasEOL: true,
            blockOrdinal: 2,
            lineOrdinal: 0,
            bbox: bbox(0, 780, 100, 792),
          },
        ],
      }))
      const embedder: EmbedderInterface = {
        embedBatch: async (texts) => texts.map(() => [1, 0]),
      }

      const layouts = await filterPageBoundaryLayouts(pages, embedder)

      expect(layouts.map((layout) => layout.text)).toEqual(
        Array.from(
          { length: 3 },
          () =>
            'The body passage begins on the same baseline as the header and continues as one complete sentence across the next visual line.'
        )
      )
      for (const layout of layouts) {
        const units = splitIntoSentenceUnits(layout.text)
        expect(units).toHaveLength(1)
        expect(units[0]?.text).toBe(layout.text)
        expect(layout.textFragments.map((fragment) => fragment.blockOrdinal)).toEqual([1, 1])
        for (const fragment of layout.textFragments) {
          expect(layout.text.slice(fragment.pageTextStart, fragment.pageTextEnd)).toBe(
            fragment.text
          )
        }
      }
    })

    it('joins wrapped lines into one downstream sentence unit on the unfiltered path', async () => {
      const pages: PageData[] = [
        {
          pageNum: 1,
          items: [
            {
              text: 'A sentence begins in one visual line and',
              x: 40,
              y: 700,
              fontSize: 12,
              hasEOL: true,
              blockOrdinal: 1,
              lineOrdinal: 0,
            },
            {
              text: 'finishes in the next line of its native block.',
              x: 40,
              y: 680,
              fontSize: 12,
              hasEOL: true,
              blockOrdinal: 1,
              lineOrdinal: 1,
            },
          ],
        },
      ]

      const [layout] = await filterPageBoundaryLayouts(pages, { embedBatch: vi.fn() })

      expect(splitIntoSentenceUnits(layout?.text ?? '').map((unit) => unit.text)).toEqual([
        'A sentence begins in one visual line and finishes in the next line of its native block.',
      ])
    })

    it('preserves every page text when no patterns are detected', async () => {
      const pages: PageData[] = ['A', 'B', 'C'].map((suffix, i) => ({
        pageNum: i + 1,
        items: [`Unique ${suffix}.`, `Content ${suffix}.`, `End ${suffix}.`].map((text, j) => ({
          text,
          x: 0,
          y: 800 - j * 20,
          fontSize: 12,
          hasEOL: true,
        })),
      }))
      // All dissimilar
      const embedder: EmbedderInterface = {
        embedBatch: vi.fn().mockResolvedValue([
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ]),
      }

      const layouts = await filterPageBoundaryLayouts(pages, embedder, { minPages: 3 })

      expect(layouts.map((layout) => layout.text)).toEqual([
        'Unique A.\nContent A.\nEnd A.',
        'Unique B.\nContent B.\nEnd B.',
        'Unique C.\nContent C.\nEnd C.',
      ])
      expect(embedder.embedBatch).toHaveBeenCalled()
    })
  })
})

/** Page 0 and page 3 carry unique text; every other page repeats the header/footer. */
function uniqueOrRepeated(index: number, cover: string, section: string, repeated: string): string {
  if (index === 0) {
    return cover
  }
  return index === 3 ? section : repeated
}

it('preserves unmatched and relocated boundaries, including an outlier inside the sample', async () => {
  const pages: PageData[] = Array.from({ length: 7 }, (_, i) => ({
    pageNum: i + 1,
    items: [
      {
        text: uniqueOrRepeated(
          i,
          'Unique cover title.',
          'Unique section title.',
          'Repeated header.'
        ),
        x: 0,
        y: i === 6 ? 600 : 800,
        fontSize: 12,
        hasEOL: true,
      },
      { text: `Body ${i}.`, x: 0, y: 400, fontSize: 12, hasEOL: true },
      {
        text: uniqueOrRepeated(
          i,
          'Unique cover ending.',
          'Unique section ending.',
          'Repeated footer.'
        ),
        x: 0,
        y: i === 6 ? 100 : 20,
        fontSize: 12,
        hasEOL: true,
      },
    ],
  }))
  const embedder: EmbedderInterface = {
    embedBatch: vi.fn(async (texts: string[]) => texts.map(() => [1, 0])),
  }
  const result = (await filterPageBoundaryLayouts(pages, embedder)).map((layout) => layout.text)
  expect(result[0]).toContain('Unique cover title.')
  expect(result[0]).toContain('Unique cover ending.')
  expect(result[3]).toContain('Unique section title.')
  expect(result[3]).toContain('Unique section ending.')
  expect(result[6]).toContain('Repeated header.')
  expect(result[6]).toContain('Repeated footer.')
  expect(result[1]).toBe('Body 1.')
  expect(embedder.embedBatch).toHaveBeenCalledTimes(2)
})

it('repairs attested line wraps within a native block and rebases fragment positions', async () => {
  const lines = [
    'An inter-',
    'national agreement on well-',
    'being.',
    'Unknown ex-',
    'ample.',
    'inter-',
    'national borders.',
    'International well-being is important.',
  ]
  const items = lines.map((text, i) => ({
    text,
    x: 0,
    y: 800 - i * 12,
    fontSize: 10,
    hasEOL: true,
    blockOrdinal: i < 6 ? 0 : 1,
    lineOrdinal: i,
  }))
  const [page] = await filterPageBoundaryLayouts([{ pageNum: 1, items }], {
    embedBatch: async () => [],
  })
  expect(page?.text).toBe(
    'An international agreement on well-being. Unknown ex- ample. inter-\nnational borders. International well-being is important.'
  )
  expect(page?.textFragments).toHaveLength(lines.length)
  for (const f of page?.textFragments ?? []) {
    expect(page?.text.slice(f.pageTextStart, f.pageTextEnd)).toBe(f.text)
    expect(lines[f.lineOrdinal]).toContain(f.text)
  }
})
