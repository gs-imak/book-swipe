import { describe, it, expect, beforeEach } from "vitest"
import { scoreBooks, applyMMR } from "@/lib/scoring-engine"
import { addPassedBookId } from "@/lib/storage"
import type { Book } from "@/lib/book-data"
import fixture from "../fixtures/ranking-pool.json"

/**
 * Ranking quality on REAL catalogue data.
 *
 * The unit tests next door prove each rule in isolation on hand-made books.
 * They cannot say whether the deck a reader actually gets is any good, and the
 * two worst ranking defects this app shipped passed every one of them. Both
 * were only visible on a few hundred real books, so that is what this runs on:
 * 413 Open Library works across eight subjects, captured through the app's own
 * transform (tests/fixtures/ranking-pool.json).
 *
 * "Own genre" is the subject the book was fetched under. It is a proxy for
 * relevance, not ground truth, so the thresholds sit well below the measured
 * values and far above the broken ones.
 *
 * The figures quoted in the comments below were measured with six readers per
 * genre (42 in all). The suite runs three per genre to stay quick; the old
 * engine fails all three checks at either size.
 */

interface FixtureBook {
  id: string
  title: string
  author: string
  rating: number
  genre: string[]
  mood: string[]
  subjects: string[]
  readinglogCount?: number
  ratingEstimated?: boolean
}

const pool: Book[] = (fixture as FixtureBook[]).map((b) => ({
  id: b.id,
  title: b.title,
  author: b.author,
  cover: "",
  rating: b.rating,
  pages: 0,
  genre: b.genre,
  mood: b.mood,
  description: "",
  publishedYear: 0,
  readingTime: "",
  metadata: { source: "openlibrary", subjects: b.subjects, readinglogCount: b.readinglogCount, ratingEstimated: b.ratingEstimated },
}))

const DECK = 15
const SEEDS = [1, 2, 3]
// Each check scores ~400 real books for every simulated reader. That is a few
// seconds on a laptop and more on a CI runner, so the default 5 s is not a
// budget this file can be held to.
const TIMEOUT_MS = 60_000

// Deterministic, so a failure is reproducible rather than a flake.
function rng(seed: number) {
  let s = seed
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296
    return s / 4294967296
  }
}
function sample<T>(list: T[], n: number, random: () => number): T[] {
  const a = [...list]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a.slice(0, n)
}
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length

const byLeadGenre: Record<string, Book[]> = {}
pool.forEach((b) => {
  ;(byLeadGenre[b.genre[0]] ??= []).push(b)
})
const GENRES = Object.keys(byLeadGenre).filter((g) => byLeadGenre[g].length >= 25)

function eachReader(run: (genre: string, liked: Book[], random: () => number) => void): void {
  for (const genre of GENRES) {
    for (const seed of SEEDS) {
      localStorage.clear()
      const random = rng(seed * 131 + genre.length * 7)
      run(genre, sample(byLeadGenre[genre], 5, random), random)
    }
  }
}

describe("ranking quality on real books", () => {
  beforeEach(() => localStorage.clear())

  it("has enough data to mean something", () => {
    expect(pool.length).toBeGreaterThan(400)
    expect(GENRES.length).toBeGreaterThanOrEqual(6)
  })

  it("keeps a reader's deck in their genre after an ordinary run of passes", () => {
    // Measured: 0.975 with the base-rate correction, 0.637 without it (and
    // 0.975 for the control that removes the same books but records no pass).
    const precision: number[] = []
    eachReader((genre, liked, random) => {
      const likedIds = new Set(liked.map((b) => b.id))
      const inGenre = (b: Book) => b.genre.includes(genre)
      const unseenOwn = byLeadGenre[genre].filter((b) => !likedIds.has(b.id))
      // Passes most of what they are shown, and they are shown their own genre.
      const passed = [
        ...sample(unseenOwn, Math.min(25, unseenOwn.length - DECK), random),
        ...sample(pool.filter((b) => !inGenre(b)), 5, random),
      ]
      passed.forEach((b) => addPassedBookId(b.id, b.genre, b.mood, b.author))
      const passedIds = new Set(passed.map((b) => b.id))

      const candidates = pool.filter((b) => !likedIds.has(b.id) && !passedIds.has(b.id))
      const deck = applyMMR(scoreBooks(candidates, liked, { excludeIds: likedIds }), DECK, 0.7)
      precision.push(deck.filter((s) => inGenre(s.book)).length / DECK)
    })
    expect(mean(precision)).toBeGreaterThan(0.9)
  }, TIMEOUT_MS)

  it("gives no lift to a book whose author only shares a first name with a liked one", () => {
    // Measured: +99 places on average (264 at worst) when author names were
    // tokenized as words; slightly negative now.
    const placesGained: number[] = []
    eachReader((genre, liked) => {
      const likedIds = new Set(liked.map((b) => b.id))
      const firstName = liked[0].author.split(/\s+/)[0]
      const candidates = pool.filter((b) => !likedIds.has(b.id))
      const victim = candidates.find((b) => !b.genre.includes(genre) && b.author.split(/\s+/)[0] !== firstName)!
      const rank = (list: Book[]) =>
        scoreBooks(list, liked, { excludeIds: likedIds }).findIndex((s) => s.book.id === victim.id)

      const before = rank(candidates)
      const after = rank(candidates.map((b) => (b.id === victim.id ? { ...b, author: `${firstName} Qwertyson` } : b)))
      placesGained.push(before - after)
    })
    expect(mean(placesGained)).toBeLessThan(5)
  }, TIMEOUT_MS)

  it("does not hand one author a run of the deck", () => {
    // Measured: longest same-author run 1.05 on average, 2 at worst.
    const longestRun: number[] = []
    eachReader((_genre, liked) => {
      const likedIds = new Set(liked.map((b) => b.id))
      const candidates = pool.filter((b) => !likedIds.has(b.id))
      const deck = applyMMR(scoreBooks(candidates, liked, { excludeIds: likedIds }), DECK, 0.7).map((s) => s.book)
      // The tail re-rank the deck performs after every swipe.
      const tail = deck.slice(3)
      const reranked = applyMMR(scoreBooks(tail, liked, { excludeIds: likedIds }), tail.length, 0.7).map((s) => s.book)

      let best = 0
      let run = 0
      let previous = ""
      for (const b of [...deck.slice(0, 3), ...reranked]) {
        run = b.author === previous ? run + 1 : 1
        previous = b.author
        best = Math.max(best, run)
      }
      longestRun.push(best)
    })
    expect(Math.max(...longestRun)).toBeLessThanOrEqual(3)
  }, TIMEOUT_MS)
})
