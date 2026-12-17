"use client"

import { Book } from "./book-data"
import { getBookReviews, getPassedBookIds, getPassedFeatures } from "./storage"
import { t } from "@/lib/i18n"

export interface RecommendationReason {
  type: "genre" | "mood" | "author" | "rating" | "community" | "similar"
  description: string
}

export interface ScoredBook {
  book: Book
  score: number
  finalScore: number
  reasons: RecommendationReason[]
  /** TF-IDF vector computed during scoring — reused by applyMMR for
   *  content-level diversity instead of the genre-string approximation. */
  vector?: SparseVector
}

// --- Stopwords ---
const STOPWORDS_LIST = [
  "the", "a", "an", "and", "or", "but", "in", "on", "at", "to", "for",
  "of", "with", "by", "from", "is", "it", "this", "that", "was", "are",
  "be", "has", "had", "have", "will", "would", "could", "should", "can",
  "not", "no", "so", "if", "as", "its", "they", "them", "their", "we",
  "our", "been", "being", "do", "does", "did", "about", "into", "over",
  "after", "before", "between", "under", "above", "than", "more", "most",
  "very", "just", "also", "then", "when", "where", "which", "who", "whom",
  "what", "how", "all", "each", "every", "both", "few", "some", "any",
  "other", "such", "only", "own", "same", "too", "out", "up", "new",
  "now", "way", "may", "even", "back", "well", "still", "one", "two",
  "first", "last", "long", "great", "little", "right", "old", "big",
  "high", "different", "small", "large", "next", "early", "young",
  "important", "world", "through", "while", "she", "her", "his", "him",
  "man", "woman", "find", "here", "thing", "many", "those", "much",
  "must", "life", "story", "book", "novel", "read", "reading",
  "available", "description", "discover", "journey",
]
const STOPWORDS: Record<string, boolean> = {}
STOPWORDS_LIST.forEach((w) => { STOPWORDS[w] = true })

function tokenize(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 2 && !STOPWORDS[t])

  // Generate bigrams for compound terms (e.g., "science fiction" → "science_fiction")
  const tokens = [...words]
  for (let i = 0; i < words.length - 1; i++) {
    const bigram = `${words[i]}_${words[i + 1]}`
    // Only keep meaningful bigrams (both words > 3 chars)
    if (words[i].length > 3 && words[i + 1].length > 3) {
      tokens.push(bigram)
    }
  }
  return tokens
}

// --- TF-IDF ---
interface Vocabulary {
  idf: Record<string, number>
}

function buildVocabulary(corpus: string[]): Vocabulary {
  const N = corpus.length
  const docFreq: Record<string, number> = {}

  corpus.forEach((doc) => {
    // Get unique tokens per document
    const seen: Record<string, boolean> = {}
    tokenize(doc).forEach((term) => {
      if (!seen[term]) {
        seen[term] = true
        docFreq[term] = (docFreq[term] || 0) + 1
      }
    })
  })

  const idf: Record<string, number> = {}
  Object.keys(docFreq).forEach((term) => {
    idf[term] = Math.log((N + 1) / (docFreq[term] + 1)) + 1 // smoothed IDF
  })

  return { idf }
}

export interface SparseVector {
  [term: string]: number
}

function computeTFIDF(text: string, vocab: Vocabulary): SparseVector {
  const tokens = tokenize(text)
  if (tokens.length === 0) return {}

  // Term frequency (normalized)
  const tf: Record<string, number> = {}
  let maxTF = 0
  tokens.forEach((t) => {
    tf[t] = (tf[t] || 0) + 1
    if (tf[t] > maxTF) maxTF = tf[t]
  })

  const vector: SparseVector = {}
  Object.keys(tf).forEach((term) => {
    const idf = vocab.idf[term]
    if (idf && idf > 1) {
      vector[term] = (tf[term] / maxTF) * idf
    }
  })
  return vector
}

function cosineSimilarity(a: SparseVector, b: SparseVector): number {
  let dot = 0
  let magA = 0
  let magB = 0

  for (const term in a) {
    magA += a[term] ** 2
    if (b[term]) dot += a[term] * b[term]
  }
  for (const term in b) {
    magB += b[term] ** 2
  }

  const denom = Math.sqrt(magA) * Math.sqrt(magB)
  return denom === 0 ? 0 : dot / denom
}

// --- Feature Extraction ---

/**
 * An author as ONE token.
 *
 * The name used to go through the tokenizer as ordinary words, so "John Green"
 * contributed "john" and "green" four times each — and every other John in the
 * catalogue matched on the first half. Measured on 413 real books: renaming an
 * off-genre candidate's author to share only a FIRST name with a liked author
 * lifted it 99 places on average (264 at worst). An author is an identity, not
 * a bag of words.
 *
 * Letters and digits only, because the tokenizer splits on everything else.
 * Diacritics are folded so "García Márquez" and "Garcia Marquez" agree; a name
 * with no Latin letters yields nothing, which is what it contributed before.
 */
export function authorToken(author: string): string {
  const slug = author
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
  return slug ? `byauthor${slug}` : ""
}

export function buildFeatureString(book: Book): string {
  const genreText = book.genre.join(" ")
  const moodText = book.mood.join(" ")
  const subjectText = book.metadata?.subjects?.slice(0, 15).join(" ") || ""
  const descWords = (book.description || "")
    .replace(/<[^>]*>/g, "")
    .split(/\s+/)
    .filter((w) => w.length > 3)
    .slice(0, 40)
    .join(" ")

  const author = authorToken(book.author)

  // Weight: author 4x, genres 3x, moods 2x, subjects+desc 1x
  return [
    book.title,
    author, author, author, author,
    genreText, genreText, genreText,
    moodText, moodText,
    subjectText,
    descWords,
  ]
    .join(" ")
    .toLowerCase()
}

// --- User Profile ---
export function buildUserProfile(likedBooks: Book[]): string {
  if (likedBooks.length === 0) return ""

  // Get review ratings to weight books by user satisfaction
  const reviews = getBookReviews()
  const ratingMap: Record<string, number> = {}
  reviews.forEach(r => { ratingMap[r.bookId] = r.rating })

  const features: string[] = []

  // Recency weighting: last 5 liked = 3x, next 5 = 2x, rest = 1x
  const recent3x = likedBooks.slice(-5)
  const recent2x = likedBooks.slice(-10, -5)
  const rest = likedBooks.slice(0, Math.max(0, likedBooks.length - 10))

  const addWithWeight = (book: Book, recencyMultiplier: number) => {
    const f = buildFeatureString(book)
    // Review rating multiplier: 5★=2x, 4★=1.5x, 3★=1x, 1-2★=0.5x, unrated=1x
    const rating = ratingMap[book.id]
    let ratingMultiplier = 1
    if (rating !== undefined) {
      if (rating >= 5) ratingMultiplier = 2
      else if (rating >= 4) ratingMultiplier = 1.5
      else if (rating <= 2) ratingMultiplier = 0.5
    }
    const totalWeight = Math.round(recencyMultiplier * ratingMultiplier)
    for (let i = 0; i < Math.max(1, totalWeight); i++) {
      features.push(f)
    }
  }

  recent3x.forEach(b => addWithWeight(b, 3))
  recent2x.forEach(b => addWithWeight(b, 2))
  rest.forEach(b => addWithWeight(b, 1))

  return features.join(" ")
}

// --- Reason Generation ---
function generateReasons(
  book: Book,
  likedBooks: Book[],
  similarityScores?: { book: Book; sim: number }[]
): RecommendationReason[] {
  const reasons: RecommendationReason[] = []

  // Find most similar liked book (strongest "similar to X" signal)
  if (similarityScores && similarityScores.length > 0) {
    const best = similarityScores[0]
    if (best.sim > 0.15) {
      reasons.push({
        type: "similar",
        description: t("scoring_engine.similar_to", { v0: best.book.title }),
      })
    }
  }

  // Author overlap — very strong signal, put near top
  const likedAuthors: Record<string, boolean> = {}
  likedBooks.forEach((b) => { likedAuthors[b.author] = true })
  if (likedAuthors[book.author]) {
    reasons.push({
      type: "author",
      description: t("scoring_engine.more_from", { v0: book.author }),
    })
  }

  // Genre overlap
  const likedGenres: Record<string, number> = {}
  likedBooks.forEach((lb) => {
    lb.genre.forEach((g) => {
      likedGenres[g] = (likedGenres[g] || 0) + 1
    })
  })
  const matchedGenres = book.genre.filter((g) => likedGenres[g] > 0)
  if (matchedGenres.length > 0) {
    const bestGenre = matchedGenres.sort(
      (a, b) => (likedGenres[b] || 0) - (likedGenres[a] || 0)
    )[0]
    reasons.push({
      type: "genre",
      description: t("scoring_engine.matches_your_love_of", { v0: bestGenre }),
    })
  }

  // Mood overlap
  const likedMoods: Record<string, number> = {}
  likedBooks.forEach((b) => b.mood.forEach((m) => {
    likedMoods[m] = (likedMoods[m] || 0) + 1
  }))
  const matchedMoods = book.mood.filter((m) => likedMoods[m])
  if (matchedMoods.length > 0) {
    const bestMood = matchedMoods.sort(
      (a, b) => (likedMoods[b] || 0) - (likedMoods[a] || 0)
    )[0]
    reasons.push({
      type: "mood",
      description: t("scoring_engine.fits_your_mood", { v0: bestMood }),
    })
  }

  // Community signal
  if (
    book.metadata?.readinglogCount &&
    book.metadata.readinglogCount > 1000
  ) {
    reasons.push({
      type: "community",
      description: t("scoring_engine.popular_with_k_readers", { v0: Math.round(book.metadata.readinglogCount / 1000) }),
    })
  }

  // Rating + genre combo for richer phrasing. Estimated (placeholder) ratings
  // are excluded — never present a fabricated number as a real rating.
  const hasRealRating = !book.metadata?.ratingEstimated
  if (hasRealRating && book.rating >= 4.0 && matchedGenres.length > 0) {
    reasons.push({
      type: "rating",
      description: t("scoring_engine.highly_rated_in", { v0: matchedGenres[0] }),
    })
  } else if (hasRealRating && book.rating >= 4.0) {
    reasons.push({
      type: "rating",
      description: t("scoring_engine.highly_rated_5", { v0: book.rating }),
    })
  }

  return reasons.length > 0
    ? reasons.slice(0, 3)
    : [{ type: "similar", description: "Picked for you" }]
}

// --- Vocabulary Cache ---
// Memoize vocabulary + user vector per liked-books set to avoid recalculation
let _cachedLikedKey = ""
let _cachedUserProfile = ""

function getLikedBooksKey(likedBooks: Book[]): string {
  // Fast fingerprint: ids + count, plus a fingerprint of review ratings so that
  // editing/adding a rating (same liked set) invalidates the cached profile —
  // buildUserProfile weights books by their review rating.
  const idKey = likedBooks.map(b => b.id).join(",")
  const ratingKey = getBookReviews()
    .map(r => `${r.bookId}:${r.rating}`)
    .sort()
    .join("|")
  return `${idKey}#${ratingKey}`
}

// Snapshot/restore the shared user-profile cache. Callers that score against an
// ad-hoc "liked" set (e.g. single-book chain building) use this to avoid
// overwriting the real user's cached profile, which would contaminate recs.
export function snapshotProfileCache(): { key: string; profile: string } {
  return { key: _cachedLikedKey, profile: _cachedUserProfile }
}

export function restoreProfileCache(snapshot: { key: string; profile: string }): void {
  _cachedLikedKey = snapshot.key
  _cachedUserProfile = snapshot.profile
}

// --- Negative Profile ---

/**
 * The genres (or moods) a reader passes MORE than their own pass rate explains.
 *
 * A pass is not a dislike. Readers pass most of what they are shown, and they
 * are shown mostly the genres they like — so a raw tally of passed genres is
 * led by the reader's FAVOURITE genre. Building the negative profile from that
 * tally taught the engine to steer away from exactly what the reader came for.
 * Measured on 413 real books, a reader with 5 likes in one genre and an
 * ordinary history of 25 passes in it: that genre's share of the deck fell
 * from 95% to 64%, and the gap filled with genres they never touched.
 *
 * So each term is compared with the reader's base rate. If they pass five
 * books for every one they like overall, a genre with 25 passes and 5 likes is
 * exactly neutral; only passes beyond that expectation count against it.
 *
 * Recent passes still weigh extra (the last 30 of the 100 considered), which
 * mirrors the recency weighting on likes.
 */
function excessPassTerms(passed: string[], liked: string[], weight: number): string[] {
  const window = passed.slice(-100)
  const recentFrom = Math.max(0, window.length - 30)

  const passWeight: Record<string, number> = {}
  let passTotal = 0
  window.forEach((term, i) => {
    const w = i >= recentFrom ? 1.5 : 1
    passWeight[term] = (passWeight[term] || 0) + w
    passTotal += w
  })

  const likeCount: Record<string, number> = {}
  liked.forEach((term) => {
    likeCount[term] = (likeCount[term] || 0) + 1
  })
  // Passes per like across everything — the reader's own base rate.
  const baseRate = liked.length > 0 ? passTotal / liked.length : 0

  const terms: string[] = []
  Object.keys(passWeight).forEach((term) => {
    const expected = (likeCount[term] || 0) * baseRate
    const repeats = Math.round((passWeight[term] - expected) * weight)
    for (let i = 0; i < repeats; i++) terms.push(term)
  })
  return terms
}

// --- Main Scoring Pipeline ---
export function scoreBooks(
  candidates: Book[],
  likedBooks: Book[],
  options?: {
    diversityWeight?: number
    communityBoost?: boolean
    excludeIds?: Set<string>
  }
): ScoredBook[] {
  const { communityBoost = true, excludeIds } = options || {}

  if (likedBooks.length === 0 || candidates.length === 0) return []

  // Filter excluded
  const filtered = excludeIds
    ? candidates.filter((b) => !excludeIds.has(b.id))
    : candidates

  if (filtered.length === 0) return []

  // Build or reuse cached user profile
  const likedKey = getLikedBooksKey(likedBooks)
  let userProfile: string
  if (likedKey === _cachedLikedKey && _cachedUserProfile) {
    userProfile = _cachedUserProfile
  } else {
    userProfile = buildUserProfile(likedBooks)
    _cachedUserProfile = userProfile
    _cachedLikedKey = likedKey
  }

  const candidateTexts = filtered.map(buildFeatureString)
  const allTexts = [userProfile, ...candidateTexts]

  // Build vocabulary from full corpus
  const vocab = buildVocabulary(allTexts)

  // Always recompute user vector with current vocab (vocab changes per candidate set)
  const userVector = computeTFIDF(userProfile, vocab)

  // Build negative profile from stored passed book features (not just current candidates)
  const passedIds = new Set(getPassedBookIds())
  const passedFeatures = getPassedFeatures()
  let negativeVector: SparseVector = {}
  if (passedFeatures.genres.length >= 5) {
    const negText = [
      // genres weighted 2x over moods
      ...excessPassTerms(passedFeatures.genres, likedBooks.flatMap((b) => b.genre), 2),
      ...excessPassTerms(passedFeatures.moods, likedBooks.flatMap((b) => b.mood), 1),
    ].join(" ")
    if (negText) negativeVector = computeTFIDF(negText, vocab)
  }
  const hasNegative = Object.keys(negativeVector).length > 0

  // Author-level negative signal: repeatedly passing an author's books should
  // suppress that author. Skipped when the user has ALSO liked the author
  // (mixed signal — the positive side already carries it).
  const passedAuthorCounts: Record<string, number> = {}
  passedFeatures.authors.forEach((a) => {
    passedAuthorCounts[a] = (passedAuthorCounts[a] || 0) + 1
  })
  const likedAuthorSet = new Set(likedBooks.map((b) => b.author))

  // Build pace preference from reviews
  const reviews = getBookReviews()
  const paceCounts: Record<string, number> = { slow: 0, medium: 0, fast: 0 }
  reviews.forEach(r => {
    if (r.pace) paceCounts[r.pace]++
  })
  const preferredPace = Object.entries(paceCounts).sort((a, b) => b[1] - a[1])[0]
  const hasPacePreference = preferredPace && preferredPace[1] >= 2

  // Detect user's explored genres for novelty injection
  const likedGenres = new Set<string>()
  likedBooks.forEach(b => b.genre.forEach(g => likedGenres.add(g.toLowerCase())))

  // Pre-compute TF-IDF vectors for each liked book (for "Similar to X" reasons)
  // Limit to last 10 liked books to keep it fast
  const recentLiked = likedBooks.slice(-10)
  const likedVectors = recentLiked.map(lb => ({
    book: lb,
    vector: computeTFIDF(buildFeatureString(lb), vocab),
  }))

  // Score each candidate
  const scored: ScoredBook[] = filtered.map((book, i) => {
    const bookVector = computeTFIDF(candidateTexts[i], vocab)
    let score = cosineSimilarity(userVector, bookVector)

    // Negative signal: penalize books similar to passed/disliked books
    if (hasNegative) {
      const negSim = cosineSimilarity(negativeVector, bookVector)
      score -= negSim * 0.3 // 30% penalty for similarity to disliked books
    }

    // Penalize books the user already swiped left on
    if (passedIds.has(book.id)) {
      score *= 0.1 // Heavy penalty — mostly filter them out
    }

    // Author-level penalty: 1 pass = ×0.85, scaling down to a ×0.5 floor
    const authorPassCount = passedAuthorCounts[book.author]
    if (authorPassCount && !likedAuthorSet.has(book.author)) {
      score *= Math.max(0.5, 1 - authorPassCount * 0.15)
    }

    // Community boost: small nudge for popular books
    if (communityBoost && book.metadata?.readinglogCount) {
      score *= 1 + Math.log10(book.metadata.readinglogCount + 1) * 0.03
    }

    // Quality boost for high-rated books — real ratings only; estimated
    // (placeholder) ratings must not manufacture a quality signal
    if (book.rating >= 4.0 && !book.metadata?.ratingEstimated) {
      score *= 1 + (book.rating - 3.5) * 0.05
    }

    // Novelty bonus: surface unexplored high-quality books. A book counts as
    // novel only when ALL its genres are unexplored — a single unfamiliar
    // genre string (common with messy API categories) is not novelty.
    const bookGenres = book.genre.map(g => g.toLowerCase())
    const isNovel = bookGenres.length > 0 && bookGenres.every(g => !likedGenres.has(g))
    if (isNovel && book.rating >= 3.8) {
      score += 0.05 // Small bump to surface unexplored high-quality books
    }

    // Pace preference: boost books matching user's preferred reading pace
    if (hasPacePreference) {
      const bookMoodsLower = book.mood.map(m => m.toLowerCase())
      const paceMap: Record<string, string[]> = {
        fast: ["fast-paced", "thrilling", "suspenseful", "action", "gripping"],
        slow: ["slow-burn", "contemplative", "literary", "meditative", "atmospheric"],
        medium: ["steady", "balanced", "engaging"],
      }
      const preferred = paceMap[preferredPace[0]] || []
      if (bookMoodsLower.some(m => preferred.some(p => m.includes(p)))) {
        score += 0.03
      }
    }

    // Compute per-liked-book similarity for reason generation
    const similarityScores = likedVectors
      .map(lv => ({ book: lv.book, sim: cosineSimilarity(lv.vector, bookVector) }))
      .sort((a, b) => b.sim - a.sim)

    const reasons = generateReasons(book, likedBooks, similarityScores)

    return { book, score, finalScore: score, reasons, vector: bookVector }
  })

  // Sort by score
  scored.sort((a, b) => b.finalScore - a.finalScore)

  return scored
}

// --- MMR Diversity ---

// Pairwise similarity for MMR. Prefers the TF-IDF vectors computed during
// scoring (content-level — catches same-series/same-theme books that cross
// genre labels); falls back to the genre/author approximation when a caller
// provides ScoredBooks without vectors.
function pairSimilarity(a: ScoredBook, b: ScoredBook): number {
  if (a.vector && b.vector) {
    const cos = cosineSimilarity(a.vector, b.vector)
    // Same-author bump: author tokens are already 4x-weighted in the vectors,
    // but sparse descriptions can still under-report the overlap.
    return a.book.author === b.book.author ? Math.min(1, cos + 0.3) : cos
  }
  const genreOverlap =
    a.book.genre.filter((g) => b.book.genre.includes(g)).length /
    Math.max(a.book.genre.length, b.book.genre.length, 1)
  const authorSim = a.book.author === b.book.author ? 0.5 : 0
  return genreOverlap + authorSim
}

export function applyMMR(
  scored: ScoredBook[],
  count: number,
  lambda: number = 0.7
): ScoredBook[] {
  // No early return when count covers the whole list: the caller that re-ranks
  // the unseen tail of the deck asks for ALL of it back, and returning the
  // input untouched there meant that path was never diversified at all.
  if (scored.length === 0) return scored

  const selected: ScoredBook[] = []
  const remaining = [...scored]

  // Always pick the top-scoring book first
  selected.push(remaining.shift()!)

  // Incremental max-similarity cache: max-to-selected is monotonic, so each
  // round only needs to compare against the most recently selected book.
  const maxSimCache = new Map<ScoredBook, number>()
  let lastSelected = selected[0]

  while (selected.length < count && remaining.length > 0) {
    let bestIdx = 0
    let bestMMR = -Infinity

    for (let i = 0; i < remaining.length; i++) {
      const item = remaining[i]
      const maxSim = Math.max(
        maxSimCache.get(item) ?? 0,
        pairSimilarity(item, lastSelected)
      )
      maxSimCache.set(item, maxSim)

      const mmrScore = lambda * item.finalScore - (1 - lambda) * maxSim
      if (mmrScore > bestMMR) {
        bestMMR = mmrScore
        bestIdx = i
      }
    }

    lastSelected = remaining.splice(bestIdx, 1)[0]
    selected.push(lastSelected)
  }

  return selected
}

// --- Genre Diversity Filter ---
export function ensureGenreDiversity(
  books: ScoredBook[],
  minGenres: number
): ScoredBook[] {
  if (books.length === 0) return books

  const selected: ScoredBook[] = []
  const genresSeen: Record<string, boolean> = {}
  let genreCount = 0
  const remaining = [...books]

  // First pass: pick one from each unseen genre
  remaining.forEach((item) => {
    if (genreCount >= minGenres) return
    const newGenre = item.book.genre.find((g) => !genresSeen[g])
    if (newGenre) {
      selected.push(item)
      item.book.genre.forEach((g) => {
        if (!genresSeen[g]) {
          genresSeen[g] = true
          genreCount++
        }
      })
    }
  })

  // Second pass: fill remaining slots
  remaining.forEach((item) => {
    if (!selected.includes(item)) {
      selected.push(item)
    }
  })

  return selected
}
