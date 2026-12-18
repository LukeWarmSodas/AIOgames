/**
 * Game title matching utilities.
 *
 * The main export — `calculateGameSimilarity` — is used by both the bulk and
 * single update-check routes.  It replaces the naïve substring check that
 * previously caused e.g. "Risk of Rain" to incorrectly match "Risk of Rain 2"
 * (and vice-versa).
 */

import { cleanGameTitle } from './steamApi';

// ── Sequel / number helpers ─────────────────────────────────────────────

/** Map of roman numerals that commonly appear in game titles → arabic. */
const ROMAN_MAP: Record<string, number> = {
  i: 1, ii: 2, iii: 3, iv: 4, v: 5,
  vi: 6, vii: 7, viii: 8, ix: 9, x: 10,
  xi: 11, xii: 12, xiii: 13, xiv: 14, xv: 15,
};

/**
 * Extract a trailing sequel number from a cleaned, lower-cased title.
 *
 * Returns `{ base, number }` where `number` is the detected sequel number
 * (arabic or roman → arabic), or `null` if no sequel indicator was found.
 *
 * Examples:
 *   "risk of rain 2"       → { base: "risk of rain", number: 2 }
 *   "grand theft auto v"   → { base: "grand theft auto", number: 5 }
 *   "borderlands"          → null
 */
function extractSequelNumber(title: string): { base: string; number: number } | null {
  const words = title.split(/\s+/);
  if (words.length < 2) return null;

  const last = words[words.length - 1];

  // Arabic number at end (1-99)
  if (/^\d{1,2}$/.test(last)) {
    const num = parseInt(last, 10);
    if (num >= 1 && num <= 99) {
      return { base: words.slice(0, -1).join(' '), number: num };
    }
  }

  // Roman numeral at end
  const roman = ROMAN_MAP[last];
  if (roman !== undefined) {
    return { base: words.slice(0, -1).join(' '), number: roman };
  }

  return null;
}

/**
 * Returns `true` when the "extra" text that one title has beyond the other
 * looks like a sequel indicator — i.e. a number, roman numeral, colon +
 * subtitle, or another named-sequel pattern.
 *
 * We intentionally keep this check broad: if there is *any* meaningful
 * additional content the titles should be treated as different games.
 */
function isSequelDifference(remaining: string): boolean {
  const r = remaining.trim();
  if (r.length === 0) return false;

  // Starts with a number or roman numeral?
  if (/^\d{1,2}\b/.test(r)) return true;
  if (ROMAN_MAP[r.split(/\s+/)[0]] !== undefined) return true;

  // Any non-trivial word(s) left means it's a different game (subtitle etc.)
  // Filter out noise words that are just edition markers we already handle
  const editionNoise = /^(goty|game of the year|definitive|ultimate|enhanced|complete|deluxe|premium|edition|version|remaster|remastered|remake)$/i;
  const meaningful = r.split(/\s+/).filter(w => w.length > 1 && !editionNoise.test(w));
  if (meaningful.length > 0) return true;

  return false;
}

// ── Main similarity function ────────────────────────────────────────────

/**
 * Calculate how similar two game titles are, returning 0..1.
 *
 * Key behaviour changes vs the old version:
 *  - A substring match where the extra part is a sequel number/subtitle
 *    returns a **low** score (0.3) instead of 0.85.
 *  - True substring matches (e.g. same game, just one title has more tags)
 *    still get 0.85.
 */
export function calculateGameSimilarity(title1: string, title2: string): number {
  const clean1 = comparableTitle(title1);
  const clean2 = comparableTitle(title2);

  // Every string contains "", so a title that cleans to nothing would score as
  // a substring of every other game.
  if (!clean1 || !clean2) return 0;

  // Exact match after cleaning
  if (clean1 === clean2) return 1.0;

  // ── Sequel-number fast path ──────────────────────────────────────────
  // If both titles have a sequel number and their bases match, compare
  // the numbers.  Same number → 1.0, different number → 0.3.
  const seq1 = extractSequelNumber(clean1);
  const seq2 = extractSequelNumber(clean2);

  if (seq1 && seq2 && seq1.base === seq2.base) {
    return seq1.number === seq2.number ? 1.0 : 0.3;
  }

  // One has a number and the other doesn't, but bases match
  // → different games ("Risk of Rain" vs "Risk of Rain 2")
  if (seq1 && !seq2 && seq1.base === clean2) return 0.3;
  if (seq2 && !seq1 && seq2.base === clean1) return 0.3;

  const words1 = clean1.split(' ');
  const words2 = clean2.split(' ');

  // ── Containment (sequel-aware), on whole words ───────────────────────
  // Comparing characters let "stray" sit inside "straya".
  const [shorter, longer] = words1.length <= words2.length ? [words1, words2] : [words2, words1];
  const at = indexOfRun(longer, shorter);
  if (at !== -1) {
    const remaining = [...longer.slice(0, at), ...longer.slice(at + shorter.length)].join(' ');
    // Extra real words ("The Game" vs "The Game Is Here") are a different game.
    if (isSequelDifference(remaining)) return 0.3;
    // Otherwise it's the same game with extra edition/tag words
    return 0.85;
  }

  // ── Word overlap (Jaccard) ───────────────────────────────────────────
  const set1 = new Set(words1);
  const set2 = new Set(words2);
  const intersection = [...set1].filter(word => set2.has(word));
  const union = new Set([...set1, ...set2]);

  return intersection.length / union.size;
}

const NUMBER_WORDS: Record<string, string> = {
  one: '1', two: '2', three: '3', four: '4', five: '5',
  six: '6', seven: '7', eight: '8', nine: '9', ten: '10',
};

/**
 * Cleaned title with spelling variants made equal, so that "Five Nights at
 * Freddy's" and "5 nights at freddys" or "Hades II" and "hades 2" compare as
 * the same words instead of relying on a loose score to bridge the gap.
 */
function comparableTitle(title: string): string {
  // Before cleaning, which would otherwise split "Tōkon" and "40,000" apart.
  const spelled = (title || '')
    .replace(/[\u2122\u00ae\u00a9]/g, '') // ™ ® ©, which NFKD would turn into letters
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // Tōkon → Tokon
    .replace(/(\d)[,.](?=\d{3}\b)/g, '$1'); // 40,000 → 40000
  const words = mergeInitials(cleanGameTitle(spelled)
    .toLowerCase()
    .replace(/[\u2018\u2019\u2032'`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    // A detached possessive ("man s") is noise.
    .filter(word => word && word !== 's'));
  return collapseRepeat(words)
    .map((word, index) => {
      if (NUMBER_WORDS[word]) return NUMBER_WORDS[word];
      // A lone "i" is only a numeral at the end ("Schedule I").
      if (word === 'i') return index === words.length - 1 && index > 0 ? '1' : word;
      const roman = ROMAN_MAP[word];
      if (roman !== undefined) return String(roman);
      // Plural and possessive spellings vary: "freddys" / "freddy", "mans" / "man".
      return word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word;
    })
    .join(' ');
}

/** "valheim valheim" → "valheim": library imports can carry the name twice. */
function collapseRepeat(words: string[]): string[] {
  const half = words.length / 2;
  if (words.length >= 2 && Number.isInteger(half)
      && words.slice(0, half).every((word, index) => word === words[half + index])) {
    return words.slice(0, half);
  }
  return words;
}

/** "p i" (from "P.I.") → "pi": a run of two or more single letters is one word. */
function mergeInitials(words: string[]): string[] {
  const merged: string[] = [];
  let run: string[] = [];
  const flush = () => {
    if (run.length >= 2) merged.push(run.join(''));
    else merged.push(...run);
    run = [];
  };
  for (const word of words) {
    if (/^[a-z]$/.test(word)) {
      run.push(word);
    } else {
      flush();
      merged.push(word);
    }
  }
  flush();
  return merged;
}

/** Index where `run` appears as consecutive words inside `words`, or -1. */
function indexOfRun(words: string[], run: string[]): number {
  if (!run.length || run.length > words.length) return -1;
  for (let start = 0; start + run.length <= words.length; start++) {
    if (run.every((word, offset) => words[start + offset] === word)) return start;
  }
  return -1;
}
