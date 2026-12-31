// Semantic Chunker implementation using Max-Min algorithm
// Based on: "Max–Min semantic chunking of documents for RAG application" (Springer, 2025)

import { cosineSimilarity } from './cosine-similarity.js'
import type { AtomicTextRange, TextChunk } from './index.js'
import { type SentenceUnit, splitIntoSentenceUnits } from './sentence-splitter.js'
import {
  type ContainmentBudget,
  splitUnitsIntoFittingRuns,
  splitUnitToFit,
} from './token-containment.js'

// ============================================
// Type Definitions
// ============================================

/**
 * Semantic Chunker configuration
 * Based on paper recommendations: hardThreshold=0.6, initConst=1.5, c=0.9
 */
export interface SemanticChunkerConfig {
  /** Hard threshold for minimum similarity (default: 0.6) */
  hardThreshold: number
  /** Initial constant for first sentence pair (default: 1.5) */
  initConst: number
  /** Scaling constant for threshold calculation (default: 0.9) */
  c: number
  /** Minimum chunk length in characters (default: 50) */
  minChunkLength: number
}

/**
 * Embedder interface for generating embeddings.
 *
 * `getTokenLimit` and `countTokens` are optional; without them the chunker
 * skips token containment.
 */
export interface EmbedderInterface {
  /** `'document'` embeds behind the model's document prompt; omitted, its default prompt. */
  embedBatch(texts: string[], role?: 'document'): Promise<number[][]>
  /** Resolved token cap, or `null` when no limit could be resolved. */
  getTokenLimit?(): Promise<number | null>
  /** True, unclamped token lengths of each text, prompt included. */
  countTokens?(texts: string[], role?: 'document'): Promise<number[]>
  /** The model's document prompt, or `''`. */
  getDocumentPrompt?(): Promise<string>
  /** Whether ingestion embeds chunks behind their document title. */
  readonly titlePrefix?: boolean
  /** Whether ingestion adds section paths to the final embedding input. */
  readonly headingPrefix?: boolean
}

// ============================================
// Performance Optimization Constants
// ============================================

/**
 * Number of recent sentences used for the pairwise minimum.
 * Based on Max-Min paper's experimental conditions (median 5 sentences per chunk).
 * Reduces complexity from O(k²) to O(WINDOW_SIZE²) = O(25) = O(1).
 */
const WINDOW_SIZE = 5

/**
 * Maximum number of sentences per chunk before forced split.
 * Safety limit to prevent computational explosion on homogeneous documents.
 * Set to 3x the paper's median chunk size for reasonable margin.
 */
const MAX_SENTENCES = 15
// Soft target measured on the retrieval fixtures. Token containment still runs last.
const INDEX_CONTEXT_LENGTH = 250

/**
 * Garbage chunks, language-agnostically: empty after trimming, only decoration
 * characters (`----`, `====`), or one character repeated over 80% of the text.
 * Anything alphanumeric is kept.
 */
export function isGarbageChunk(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0) {
    return true
  }

  // If contains any alphanumeric, consider valid content
  if (/[a-zA-Z0-9]/.test(trimmed)) {
    return false
  }

  // Decoration line patterns only (----, ====, ****, etc.)
  if (/^[-=_.*#|~`@!%^&*()[\]{}\\/<>:+\s]+$/.test(trimmed)) {
    return true
  }

  // Excessive repetition of single character (>80%)
  const charCounts = new Map<string, number>()
  for (const char of trimmed) {
    charCounts.set(char, (charCounts.get(char) ?? 0) + 1)
  }
  const maxCount = Math.max(...charCounts.values())
  if (maxCount / trimmed.length > 0.8) {
    return true
  }

  return false
}

// ============================================
// Default Configuration
// ============================================

/** Default minimum chunk length in characters */
export const DEFAULT_MIN_CHUNK_LENGTH = 50

// ============================================
// Token Containment (stages A and C)
// ============================================

/** Joins a group's units into the chunk text, which is also what containment measures. */
function joinUnits(units: readonly SentenceUnit[]): string {
  return units.map((unit) => unit.text).join(' ')
}

/**
 * The embedder's token budget, or `null` when the optional members are absent
 * or no limit could be resolved. Containment is then skipped entirely.
 *
 * Every measurement is taken with `textPrefix` prepended and the document
 * prompt applied, since the caller embeds each chunk behind both.
 */
export async function resolveContainmentBudget(
  embedder: EmbedderInterface,
  textPrefix: string
): Promise<ContainmentBudget | null> {
  const { getTokenLimit, countTokens } = embedder
  if (!getTokenLimit || !countTokens) {
    return null
  }
  const cap = await getTokenLimit.call(embedder)
  if (cap === null) {
    return null
  }
  return {
    cap,
    countTokens: (texts) =>
      countTokens.call(
        embedder,
        texts.map((text) => textPrefix + text),
        'document'
      ),
  }
}

/** One measurement pass over `texts`, rejecting a counter that drops inputs. */
async function measureAll(texts: string[], budget: ContainmentBudget): Promise<number[]> {
  const measured = await budget.countTokens(texts)
  if (measured.length !== texts.length) {
    throw new Error(
      `Token counter returned ${measured.length} measurements for ${texts.length} texts`
    )
  }
  return measured
}

/**
 * Reduce sentence units to pieces within the cap, before embedding.
 *
 * Admission is judged here, on the whole unit, and recorded on its pieces: a
 * fragment can be noise by itself — a run of one character reads as pure
 * repetition — so judging pieces would drop text the parent was admitted with.
 */
async function containUnits(
  units: SentenceUnit[],
  budget: ContainmentBudget
): Promise<SentenceUnit[]> {
  const measured = await measureAll(
    units.map((unit) => unit.text),
    budget
  )
  const contained: SentenceUnit[] = []
  for (const [index, unit] of units.entries()) {
    const unitTokens = measured[index] ?? 0
    if (unitTokens <= budget.cap) {
      contained.push(unit)
      continue
    }
    const admitted = !isGarbageChunk(unit.text)
    const pieces = await splitUnitToFit(unit, budget)
    contained.push(
      ...pieces.map((piece) => (admitted ? { ...piece, containmentSplit: true } : piece))
    )
  }
  return contained
}

/**
 * Reduce admitted groups to runs of whole units within the cap. A group that
 * fits is returned untouched, so content inside the window keeps its boundaries.
 */
async function containGroups(
  groups: SentenceUnit[][],
  budget: ContainmentBudget
): Promise<SentenceUnit[][]> {
  const measured = await measureAll(groups.map(joinUnits), budget)
  const contained: SentenceUnit[][] = []
  for (const [index, group] of groups.entries()) {
    if ((measured[index] ?? 0) <= budget.cap) {
      contained.push(group)
      continue
    }
    contained.push(...(await splitUnitsIntoFittingRuns(group, { ...budget, joinUnits })))
  }
  return contained
}

interface IndexContext {
  textPrefix: string
  headings: readonly { offset: number }[]
}

interface EmbeddedUnit extends SentenceUnit {
  embedding: number[]
}

type SentenceGroup = [EmbeddedUnit, ...EmbeddedUnit[]]

function lastSentence(group: SentenceGroup): EmbeddedUnit {
  return group.at(-1) ?? group[0]
}

function canPack(group: SentenceGroup, text = joinUnits(group)): boolean {
  return !group.some((unit) => unit.atomic || unit.containmentSplit) && !isGarbageChunk(text)
}

function canAbsorb(neighbor: SentenceGroup, group: SentenceGroup): boolean {
  return group.length + neighbor.length <= MAX_SENTENCES && canPack(neighbor)
}

/**
 * Mark only existing Max-Min boundaries. A break belongs to the first unit
 * after it, so it survives a merge on either side without rescanning headings.
 */
function protectedStarts(
  groups: readonly SentenceGroup[],
  text: string,
  headings: IndexContext['headings']
): Set<EmbeddedUnit> {
  const starts = new Set<EmbeddedUnit>()
  let heading = 0
  let end = 0
  for (const group of groups) {
    const first = group[0]
    while ((headings[heading]?.offset ?? Infinity) < end) {
      heading++
    }
    if (
      (headings[heading]?.offset ?? Infinity) <= first.sourceStart ||
      /\n\s*\n/.test(text.slice(end, first.sourceStart))
    ) {
      starts.add(first)
    }
    end = lastSentence(group).sourceEnd
  }
  return starts
}

/**
 * Build the stored chunks. Offsets come from the first and last unit, never from
 * an index into the joined text: the join uses a single space while the source
 * may hold newlines or repeated whitespace.
 */
function convertPiecesToChunks(pieces: SentenceUnit[][]): TextChunk[] {
  const chunks: TextChunk[] = []
  for (const piece of pieces) {
    const firstUnit = piece[0]
    const lastUnit = piece[piece.length - 1]
    if (!firstUnit || !lastUnit) {
      continue
    }
    chunks.push({
      text: joinUnits(piece),
      index: chunks.length,
      sourceStart: firstUnit.sourceStart,
      sourceEnd: lastUnit.sourceEnd,
    })
  }
  return chunks
}

const DEFAULT_SEMANTIC_CHUNKER_CONFIG: SemanticChunkerConfig = {
  hardThreshold: 0.6,
  initConst: 1.5,
  c: 0.9,
  minChunkLength: DEFAULT_MIN_CHUNK_LENGTH,
}

// ============================================
// SemanticChunker Class
// ============================================

/**
 * Semantic chunker using the Max-Min algorithm: a sentence joins the current
 * chunk when its maximum similarity to any member exceeds the minimum
 * similarity between existing members, adjusted by the threshold.
 */
export class SemanticChunker {
  private readonly config: SemanticChunkerConfig

  constructor(config: Partial<SemanticChunkerConfig> = {}) {
    this.config = { ...DEFAULT_SEMANTIC_CHUNKER_CONFIG, ...config }
  }

  /**
   * Split text into semantically coherent chunks. `indexContext.textPrefix` is the text the
   * caller will prepend to each chunk before embedding; it is not added to the
   * returned chunks, but token containment budgets for it.
   */
  async chunkText(
    text: string,
    embedder: EmbedderInterface,
    atomicRanges: readonly AtomicTextRange[] = [],
    indexContext?: IndexContext
  ): Promise<TextChunk[]> {
    // The splitter validates supplied ranges even when the text is empty.
    const sentenceUnits = splitIntoSentenceUnits(text, atomicRanges)
    if (sentenceUnits.length === 0) {
      return []
    }

    const budget = await resolveContainmentBudget(embedder, indexContext?.textPrefix ?? '')
    const units = budget ? await containUnits(sentenceUnits, budget) : sentenceUnits

    const embeddings = await embedder.embedBatch(units.map((unit) => unit.text))
    const sentenceGroups = this.groupSentences(units, embeddings)

    // Only indexing needs passage context. PDF title extraction uses the original groups.
    const groups = indexContext
      ? this.mergeShortGroups(sentenceGroups, text, indexContext.headings)
      : sentenceGroups
    const admitted = groups.filter((group) => this.admitsGroup(group))
    const pieces = budget ? await containGroups(admitted, budget) : admitted

    return convertPiecesToChunks(pieces)
  }

  /**
   * Whether a sentence group becomes stored chunks. A group holding a
   * containment piece is already admitted, judged before the split, so neither
   * filter re-runs on a fragment of it. Otherwise garbage is rejected and the
   * minimum length is waived for an atomic unit, which must stay whole.
   */
  private admitsGroup(group: SentenceUnit[]): boolean {
    if (group.some((unit) => unit.containmentSplit)) {
      return true
    }
    const groupText = joinUnits(group)
    if (isGarbageChunk(groupText)) {
      return false
    }
    return group.some((unit) => unit.atomic) || groupText.length >= this.config.minChunkLength
  }

  /** Keep the embedding with its source unit through both grouping passes. */
  private groupSentences(units: SentenceUnit[], embeddings: number[][]): SentenceGroup[] {
    const groups: SentenceGroup[] = []
    for (const [index, unit] of units.entries()) {
      const embedding = embeddings[index]
      if (!embedding) {
        throw new Error(`Missing embedding for sentence ${index}`)
      }
      const sentence = { ...unit, embedding }
      const current = groups.at(-1)
      if (current && this.continuesGroup(current, embedding)) {
        current.push(sentence)
      } else {
        groups.push([sentence])
      }
    }
    return groups
  }

  private continuesGroup(group: SentenceGroup, embedding: number[]): boolean {
    const { initConst, hardThreshold, c } = this.config
    if (group.length === 1) {
      return initConst * this.cosineSimilarity(group[0].embedding, embedding) > hardThreshold
    }
    if (group.length >= MAX_SENTENCES) {
      return false
    }

    // Max-Min compares the candidate to the whole group, but estimates
    // internal coherence over only the most recent sentences.
    const maxSim = Math.max(
      ...group.map((unit) => this.cosineSimilarity(embedding, unit.embedding))
    )
    const sigmoid = 1 / (1 + Math.exp(-group.length))
    const threshold = Math.max(hardThreshold, c * this.recentMinSimilarity(group) * sigmoid)
    return maxSim > threshold
  }

  private recentMinSimilarity(group: SentenceGroup): number {
    const recent = group.slice(-WINDOW_SIZE)
    let min = 1
    for (const [i, unit] of recent.entries()) {
      for (let j = i + 1; j < recent.length; j++) {
        const other = recent[j]
        if (other) {
          min = Math.min(min, this.cosineSimilarity(unit.embedding, other.embedding))
        }
      }
    }
    return min
  }

  /**
   * Consume groups in source order. A tie keeps the forward direction: the
   * enlarged right group is reconsidered on the next iteration. A left
   * merge appends to an already settled passage.
   */
  private mergeShortGroups(
    groups: SentenceGroup[],
    text: string,
    headings: IndexContext['headings']
  ): SentenceGroup[] {
    const breaks = protectedStarts(groups, text, headings)
    const packed: SentenceGroup[] = []
    for (const [index, group] of groups.entries()) {
      const body = joinUnits(group)
      if (body.length >= INDEX_CONTEXT_LENGTH || !canPack(group, body)) {
        packed.push(group)
        continue
      }

      const left = packed.at(-1)
      const right = groups[index + 1]
      const canJoinLeft = left && !breaks.has(group[0]) && canAbsorb(left, group)
      const canJoinRight = right && !breaks.has(right[0]) && canAbsorb(right, group)
      if (
        canJoinLeft &&
        (!canJoinRight ||
          this.boundarySimilarity(left, group) > this.boundarySimilarity(group, right))
      ) {
        left.push(...group)
      } else if (canJoinRight) {
        right.unshift(...group)
      } else {
        packed.push(group)
      }
    }
    return packed
  }

  private boundarySimilarity(left: SentenceGroup, right: SentenceGroup): number {
    return this.cosineSimilarity(lastSentence(left).embedding, right[0].embedding)
  }

  cosineSimilarity(vec1: number[], vec2: number[]): number {
    return cosineSimilarity(vec1, vec2)
  }
}
