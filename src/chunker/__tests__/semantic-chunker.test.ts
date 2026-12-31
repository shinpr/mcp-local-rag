import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TextChunk } from '../index.js'
import { type EmbedderInterface, isGarbageChunk, SemanticChunker } from '../semantic-chunker.js'
import {
  denseScriptChunks,
  denseScriptDocument,
  fixtureEmbeddings,
  latinChunks,
  latinDocument,
} from './main-boundary-fixture.js'

describe('SemanticChunker', () => {
  let chunker: SemanticChunker
  let mockEmbedder: EmbedderInterface

  beforeEach(() => {
    chunker = new SemanticChunker()
    mockEmbedder = { embedBatch: vi.fn() }
  })

  // --------------------------------------------
  // Basic functionality
  // --------------------------------------------
  describe('Basic chunking', () => {
    it('should return empty array for empty text', async () => {
      const result = await chunker.chunkText('', mockEmbedder)
      expect(result).toEqual([])
    })

    it('should return empty array for whitespace only', async () => {
      const result = await chunker.chunkText('   \n\n   ', mockEmbedder)
      expect(result).toEqual([])
    })

    it('should handle single sentence', async () => {
      const text = 'This is a single sentence that is long enough to be a valid chunk on its own.'

      vi.mocked(mockEmbedder.embedBatch).mockResolvedValue([[1, 0, 0]])

      const result = await chunker.chunkText(text, mockEmbedder)

      expect(result).toHaveLength(1)
      expect(result[0]?.text).toContain('This is a single sentence')
      expect(result[0]?.index).toBe(0)
    })
  })

  // --------------------------------------------
  // Max-Min algorithm behavior
  // --------------------------------------------
  describe('Max-Min algorithm', () => {
    it('compares the best match against a threshold set by the weakest pair', async () => {
      const backups = 'A backup is made every night. The backup expires in one week.'
      const access =
        'Access requires a hardware key. Enrollment is available online. Register a device first. Use a hardware key to sign in.'
      vi.mocked(mockEmbedder.embedBatch).mockResolvedValue([
        [4, -5],
        [4, -5],
        [1, 0], // 0.625 falls below the cohesive backup pair's 0.79 threshold.
        [2, 3], // 0.55 is enough for the first pair in the access group.
        [2, 1],
        // Only the first access sentence matches: 0.625 clears 0.60 (min) but not 0.66 (mean).
        [4, -5],
      ])

      const chunks = await chunker.chunkText([backups, access].join(' '), mockEmbedder)

      expect(chunks.map((chunk) => chunk.text)).toEqual([backups, access])
    })
  })

  // --------------------------------------------
  // Configuration options
  // --------------------------------------------
  describe('Configuration', () => {
    it('should respect hardThreshold setting', async () => {
      // Create chunker with very high threshold (forces more splits)
      const strictChunker = new SemanticChunker({
        hardThreshold: 0.95,
        minChunkLength: 10,
      })

      const text = 'First sentence here. Second sentence here. Third sentence here.'

      // The first pair passes the relaxed threshold; the third misses 0.95.
      vi.mocked(mockEmbedder.embedBatch).mockResolvedValue([
        [1, 0, 0],
        [0.8, 0.2, 0],
        [0.6, 0.4, 0], // Below 0.95 threshold
      ])

      const result = await strictChunker.chunkText(text, mockEmbedder)

      // hardThreshold 0.95 splits sentence 3 (sim ≈0.94 < 0.95) into its own
      // chunk; a lower threshold would merge all three. → deterministically 2.
      expect(result).toHaveLength(2)
      expect(result[0]?.text).toContain('First sentence')
      expect(result[0]?.text).toContain('Second sentence')
      expect(result[1]?.text).toContain('Third sentence')
      expect(result[1]?.text).not.toContain('Second sentence')
    })

    it('filters prose against the configured minimum, not the default', async () => {
      const short = 'The archive contains all completed transfers and their metadata.'
      const long =
        'Administrators can retrieve the original files from the dashboard even after the project has been closed.'
      vi.mocked(mockEmbedder.embedBatch).mockResolvedValue([
        [1, 0],
        [0, 1],
      ])

      const result = await new SemanticChunker({ minChunkLength: 100 }).chunkText(
        `${short} ${long}`,
        mockEmbedder
      )

      expect(result.map((chunk) => chunk.text)).toEqual([long])
    })

    it('should retain a short atomic row without changing ordinary prose filtering', async () => {
      const shortRow = 'Code: 42'
      vi.mocked(mockEmbedder.embedBatch).mockResolvedValue([[1, 0, 0]])

      await expect(chunker.chunkText(shortRow, mockEmbedder)).resolves.toEqual([])
      await expect(
        chunker.chunkText(shortRow, mockEmbedder, [{ start: 0, end: shortRow.length }])
      ).resolves.toEqual([{ text: shortRow, index: 0, sourceStart: 0, sourceEnd: shortRow.length }])
    })

    it('should embed and persist a multi-sentence atomic row as one unit', async () => {
      const row = 'Field: 42\nDescription: First sentence. Second sentence.'
      vi.mocked(mockEmbedder.embedBatch).mockResolvedValue([[1, 0, 0]])

      const result = await chunker.chunkText(row, mockEmbedder, [{ start: 0, end: row.length }])

      expect(mockEmbedder.embedBatch).toHaveBeenCalledWith([row])
      expect(result).toEqual([{ text: row, index: 0, sourceStart: 0, sourceEnd: row.length }])
    })

    it('should keep an atomic row intact when grouped with neighboring prose', async () => {
      const before = 'Context before the table row is intentionally long enough.'
      const row = 'Code: 42\nDescription: First sentence. Second sentence.'
      const after = 'Context after the table row is also intentionally long enough.'
      const text = `${before}\n\n${row}\n\n${after}`
      const rowStart = before.length + 2
      const embedding = [1, 0, 0]
      vi.mocked(mockEmbedder.embedBatch).mockResolvedValue([embedding, embedding, embedding])

      const result = await chunker.chunkText(text, mockEmbedder, [
        { start: rowStart, end: rowStart + row.length },
      ])

      expect(mockEmbedder.embedBatch).toHaveBeenCalledWith([before, row, after])
      expect(result).toEqual([
        {
          text: `${before} ${row} ${after}`,
          index: 0,
          sourceStart: 0,
          sourceEnd: text.length,
        },
      ])
    })

    it('should continue applying the garbage filter to atomic ranges', async () => {
      const decoration = '--------'
      vi.mocked(mockEmbedder.embedBatch).mockResolvedValue([[1, 0, 0]])

      const result = await chunker.chunkText(decoration, mockEmbedder, [
        { start: 0, end: decoration.length },
      ])

      expect(result).toEqual([])
    })

    it('exposes exact source envelopes without changing atomic grouping or chunk indices', async () => {
      const source =
        '  Repeated sentence.  \n\n[Visual content on page 1, visual 0: 📊 repeated.]\n\nRepeated sentence.'
      const caption = '[Visual content on page 1, visual 0: 📊 repeated.]'
      const captionStart = source.indexOf(caption)
      const envelopeChunker = new SemanticChunker({
        hardThreshold: 0.99,
        initConst: 0.1,
        minChunkLength: 1,
      })
      vi.mocked(mockEmbedder.embedBatch).mockResolvedValue([
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ])

      const result = await envelopeChunker.chunkText(source, mockEmbedder, [
        { start: captionStart, end: captionStart + caption.length },
      ])

      expect(result).toEqual([
        {
          text: 'Repeated sentence.',
          index: 0,
          sourceStart: 2,
          sourceEnd: 20,
        },
        {
          text: caption,
          index: 1,
          sourceStart: captionStart,
          sourceEnd: captionStart + caption.length,
        },
        {
          text: 'Repeated sentence.',
          index: 2,
          sourceStart: source.lastIndexOf('Repeated sentence.'),
          sourceEnd: source.length,
        },
      ])
    })
  })

  // --------------------------------------------
  // Edge cases
  // --------------------------------------------
  describe('Edge cases', () => {
    it('should handle embedder errors gracefully', async () => {
      const text = 'This is a test sentence.'

      vi.mocked(mockEmbedder.embedBatch).mockRejectedValue(new Error('Embedder failed'))

      await expect(chunker.chunkText(text, mockEmbedder)).rejects.toThrow('Embedder failed')
    })
  })

  it.each([
    { direction: 'identical', vector: [2, 0], expected: 1 },
    { direction: 'orthogonal', vector: [0, 1], expected: 0 },
    { direction: 'opposite', vector: [-1, 0], expected: -1 },
  ])('computes cosine similarity for $direction directions', ({ vector, expected }) => {
    expect(chunker.cosineSimilarity([2, 0], vector)).toBeCloseTo(expected, 5)
  })

  describe('Indexing short groups', () => {
    // At 250 characters neither neighbor initiates a merge. Their touching
    // sentences point along the x and y axes, but have different magnitudes.
    const left = '. Left edge.'.padStart(250, 'L')
    const right = 'Right edge. '.padEnd(250, 'R')
    const note = 'A short note. A follow-up.'
    const context = { textPrefix: '', headings: [] }

    // Both scores are positive, so the sign of one score cannot decide the winner.
    // In the first case the raw dot product would incorrectly favor the right.
    it.each([
      {
        direction: 'left',
        first: [2, 3, 8],
        last: [0, 1, 8],
        expected: [`${left} ${note}`, right],
      },
      {
        direction: 'right',
        first: [1, 0, 8],
        last: [3, 2, 8],
        expected: [left, `${note} ${right}`],
      },
      {
        direction: 'right on a tie',
        first: [1, 2, 6],
        last: [2, 1, 6],
        expected: [left, `${note} ${right}`],
      },
    ])(
      'joins the note to the $direction using the adjacent sentences',
      async ({ first, last, expected }) => {
        vi.mocked(mockEmbedder.embedBatch).mockResolvedValue([
          [3, 0, -4],
          [1, 0, 0],
          first,
          last,
          [0, 3, 0],
          [0, 3, 4],
        ])
        const source = [left, note, right].join(' ')
        const chunks = await chunker.chunkText(source, mockEmbedder, [], context)

        expect(chunks.map((chunk) => chunk.text)).toEqual(expected)
        expect(chunks.map((chunk) => source.slice(chunk.sourceStart, chunk.sourceEnd))).toEqual(
          expected
        )
      }
    )

    it('keeps the 15-sentence limit when merging short groups', async () => {
      const sentences = Array.from({ length: 17 }, (_, i) => `Item number ${i + 1}.`)
      const embedder = { embedBatch: async (texts: string[]) => texts.map(() => [1, 0]) }
      const chunks = await new SemanticChunker({ minChunkLength: 1 }).chunkText(
        sentences.join(' '),
        embedder,
        [],
        context
      )

      expect(chunks.map((chunk) => chunk.text)).toEqual([
        sentences.slice(0, 15).join(' '),
        sentences.slice(15).join(' '),
      ])
    })
  })
})

// --------------------------------------------
// isGarbageChunk tests
// --------------------------------------------
describe('isGarbageChunk', () => {
  it('rejects blank or decoration-only lines', () => {
    for (const text of ['', ' \n\t', '--------', '========', '***---***']) {
      expect(isGarbageChunk(text), text).toBe(true)
    }
  })

  it('keeps text and numbers even among repeated decoration', () => {
    for (const text of ['/* Section 1 ============ */', '---------7', 'こんにちは']) {
      expect(isGarbageChunk(text), text).toBe(false)
    }
  })

  it('rejects repetition only above 80% for text without ASCII letters or digits', () => {
    expect(isGarbageChunk('●●●●○')).toBe(false)
    expect(isGarbageChunk('●●●●●○')).toBe(true)
  })
})

describe('Measured token containment', () => {
  const chunker = new SemanticChunker()
  const codeUnitTokens = (text: string): number => text.length

  // Identical embeddings let the token budget, not a topic change, force a split.
  function measuredEmbedder(cap: number, tokensOf = codeUnitTokens): EmbedderInterface {
    return {
      embedBatch: async (texts) => texts.map(() => [1, 0]),
      getTokenLimit: async () => cap,
      countTokens: async (texts) => texts.map(tokensOf),
    }
  }

  function expectOrderedSpans(chunks: TextChunk[], text: string): void {
    let previousEnd = 0
    for (const chunk of chunks) {
      expect(chunk.sourceStart).toBeGreaterThanOrEqual(previousEnd)
      expect(chunk.sourceEnd).toBeGreaterThan(chunk.sourceStart)
      expect(chunk.sourceEnd).toBeLessThanOrEqual(text.length)
      previousEnd = chunk.sourceEnd
    }
  }

  function expectWithinCap(inputs: string[], cap: number, tokensOf = codeUnitTokens): void {
    for (const input of inputs) {
      expect(tokensOf(input)).toBeLessThanOrEqual(cap)
    }
  }

  it('embeds the whole sentence in order without exceeding the measured token budget', async () => {
    // The sentence fits by character count but not by token count.
    const text = 'BackupsExpireAfterNinetyDays'
    const cap = 30
    const tokensOf = (part: string) => 2 * part.length
    const embedder = measuredEmbedder(cap, tokensOf)
    const embedBatch = vi.fn(embedder.embedBatch)

    await chunker.chunkText(text, { ...embedder, embedBatch })

    const inputs = embedBatch.mock.calls.flatMap(([batch]) => batch)
    expect(inputs.join('')).toBe(text)
    expectWithinCap(inputs, cap, tokensOf)
  })

  it('splits an oversized group at unit boundaries only', async () => {
    const sentences = [
      'Alpha sentence number one.',
      'Beta sentence number two.',
      'Gamma sentence number three.',
      'Delta sentence number four.',
      'Epsilon sentence number five.',
      'Zeta sentence number six.',
    ]
    const text = sentences.join(' ')
    const cap = 60
    const embedder = measuredEmbedder(cap)

    const chunks = await chunker.chunkText(text, embedder)

    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      // Every cut fell between sentences: each part of a chunk is a whole unit.
      for (const part of chunk.text.split(/(?<=\.)\s/)) {
        expect(sentences).toContain(part)
      }
      expect(text.slice(chunk.sourceStart, chunk.sourceEnd)).toBe(chunk.text)
    }
    const bodies = chunks.map((chunk) => chunk.text)
    expect(bodies.join(' ')).toBe(text)
    expect(chunks.map((chunk) => chunk.index)).toEqual(chunks.map((_, index) => index))
    expectWithinCap(bodies, cap)
    expectOrderedSpans(chunks, text)
  })

  it.each([
    { kind: 'ordinary', text: 'Each archived report remains available for exactly ninety days.' },
    {
      kind: 'atomic',
      text: 'File: Archive.\nRetention: Keep the original report for ninety days.',
    },
  ])(
    'keeps short pieces of an oversized $kind unit at their original offsets',
    async ({ kind, text }) => {
      const ranges = kind === 'atomic' ? [{ start: 0, end: text.length }] : []
      const cap = 30 // Every piece is shorter than the ordinary admission minimum.
      // Keep identical embeddings from rejoining the pieces before the length check.
      const pieceChunker = new SemanticChunker({ initConst: 0.1 })

      const chunks = await pieceChunker.chunkText(text, measuredEmbedder(cap), ranges)

      const bodies = chunks.map((chunk) => chunk.text)
      expect(bodies.join('')).toBe(text)
      for (const chunk of chunks) {
        expect(text.slice(chunk.sourceStart, chunk.sourceEnd)).toBe(chunk.text)
      }
      expectWithinCap(bodies, cap)
      expectOrderedSpans(chunks, text)
    }
  )

  it('leaves text that measures inside the cap unsplit, whatever its script mix', async () => {
    // Longer than the former 400-character cutoff, but within the measured budget.
    const text =
      `Release notes for the 位置窗口 guard: ${'密集文字的容纳以真实词元度量为准 containment keeps prose whole '.repeat(9)}`.trimEnd()
    const embedder = measuredEmbedder(512)

    const chunks = await chunker.chunkText(text, embedder)

    expect(chunks).toEqual([{ text, index: 0, sourceStart: 0, sourceEnd: text.length }])
  })

  it('stores a grapheme that measures over the cap and keeps chunking the rest', async () => {
    // U+20000 is one grapheme of two UTF-16 code units; the counter makes it
    // indivisibly oversized, which is the exception stage A cannot reduce.
    const astral = String.fromCodePoint(0x20000)
    const head = 'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu.'
    const tail = 'Tail sentence also long enough to be its own ordinary chunk in this fixture.'
    const text = `${head} ${astral}. ${tail}`
    const embedder = measuredEmbedder(30, (piece) =>
      [...piece].reduce((sum, character) => sum + (character === astral ? 100 : 1), 0)
    )

    const chunks = await chunker.chunkText(text, embedder)

    expect(chunks.some((chunk) => chunk.text.includes(astral))).toBe(true)
    const joined = chunks.map((chunk) => chunk.text).join(' ')
    expect(joined).toContain('Alpha beta gamma')
    expect(joined).toContain('in this fixture.')
    expectOrderedSpans(chunks, text)
  })

  it('keeps rejecting an oversized garbage group', async () => {
    const embedder = measuredEmbedder(30)

    const chunks = await chunker.chunkText('-'.repeat(600), embedder)

    expect(chunks).toEqual([])
  })

  it('keeps every piece of a non-garbage unit whose fragments look like noise', async () => {
    // The suffix makes the unit admissible. After splitting, the repeated
    // prefix alone spans multiple groups that would fail the noise filter.
    const text = `${'\u6f22'.repeat(800)}${'abcdefghijklmnopqrstuvwxyz'.repeat(8)}tail`
    expect(isGarbageChunk(text)).toBe(false)
    const embedder = measuredEmbedder(50)

    const chunks = await chunker.chunkText(text, embedder)

    expect(chunks.map((chunk) => chunk.text).join('')).toBe(text)
    expect(chunks[0]?.sourceStart).toBe(0)
    expect(chunks.at(-1)?.sourceEnd).toBe(text.length)
    expectOrderedSpans(chunks, text)
  })

  it('budgets for the text prefix the caller will embed each chunk behind', async () => {
    const text = 'abcdefghij'.repeat(6)
    const prefix = 'Title: T\n\n'
    const cap = 30
    const embedder = measuredEmbedder(cap)

    const chunks = await chunker.chunkText(text, embedder, [], {
      textPrefix: prefix,
      headings: [],
    })

    const bodies = chunks.map((chunk) => chunk.text)
    expect(bodies.join('')).toBe(text)
    expectWithinCap(
      bodies.map((body) => prefix + body),
      cap
    )
    expectOrderedSpans(chunks, text)
  })
})

// --------------------------------------------
// Boundary preservation against `main` (AC-011, AC-016)
// --------------------------------------------
describe('Boundary preservation against main', () => {
  /** Every fixture unit and group measures well inside this cap. */
  const CAP = 512

  /** One token per UTF-16 code unit, so a measurement is readable as a length. */
  const embedBatch = (texts: string[]): Promise<number[][]> =>
    Promise.resolve(fixtureEmbeddings(texts))
  const countTokens = (texts: string[]): Promise<number[]> =>
    Promise.resolve(texts.map((text) => text.length))

  const documents = [
    { document: 'Latin', text: latinDocument, mainChunks: latinChunks },
    { document: 'dense-script', text: denseScriptDocument, mainChunks: denseScriptChunks },
  ]

  const configurations = [
    {
      configuration: 'a resolved cap that every unit and group fits',
      embedder: { embedBatch, getTokenLimit: () => Promise.resolve(CAP), countTokens },
    },
    { configuration: 'an embedder exposing neither optional member', embedder: { embedBatch } },
    {
      configuration: 'an embedder whose getTokenLimit resolves to null',
      embedder: { embedBatch, getTokenLimit: () => Promise.resolve(null), countTokens },
    },
  ]

  // A degraded embedder skips containment before either script matters.
  const [resolvedCap, ...degraded] = configurations
  const cases = [
    ...documents.map((document) => ({ ...resolvedCap, ...document })),
    ...degraded.map((configuration) => ({ ...configuration, ...documents[0] })),
  ]

  it.each(cases)(
    'reproduces main’s chunks for the $document document with $configuration',
    async ({ text, mainChunks, embedder }) => {
      const chunker = new SemanticChunker()

      const chunks = await chunker.chunkText(text, embedder)

      expect(chunks).toEqual(mainChunks)
    }
  )
})
