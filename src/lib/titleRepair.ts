import { TrackedGame } from './models';
import { cleanGameTitle, decodeHtmlEntities } from '../utils/steamApi';
import logger from '../utils/logger';

/** A numeral left last by the truncation was stored in digits ("VII" → "7"). */
function sameWord(word: string, stored: string | undefined): boolean {
  return word === stored || cleanGameTitle(`x ${word}`) === `x ${stored}`;
}

/**
 * Work out the correct title for a game stored while cleanGameTitle dropped
 * words next to a hyphen ("Ember Express-TENOKE" → "ember") or year-like names
 * ("NBA 2K27" → "nba"). Returns null when the stored title is not explained by that bug, so renamed games are left alone.
 */
export function repairedTitle(storedTitle: string, originalTitle: string): string | null {
  const fixed = cleanGameTitle(originalTitle);
  const stored = storedTitle.trim().toLowerCase();
  if (!fixed || fixed === stored) return null;
  if (!stored) return fixed;

  // Only these words could have been lost.
  const raw = decodeHtmlEntities(originalTitle).toLowerCase();
  const droppable = new Set<string>();
  for (const match of raw.matchAll(/([\p{L}\p{N}'’]+)(?=-)|(?<=-)([\p{L}\p{N}'’]+)/gu)) {
    for (const word of cleanGameTitle(match[1] || match[2]).split(' ')) droppable.add(word);
  }

  const storedWords = stored.split(/\s+/);
  let next = 0;
  for (const word of fixed.split(' ')) {
    if (sameWord(word, storedWords[next])) next += 1;
    else if (!droppable.has(word) && !/^\d+[kx]\d*$/.test(word)) return null;
  }
  return next === storedWords.length ? fixed : null;
}

/** Idempotent; runs at startup before the library scan matches on these titles. */
export async function repairTruncatedTitles(): Promise<number> {
  const games = await TrackedGame.find({ originalTitle: /-|\d[kx]/i })
    .select('_id title originalTitle')
    .lean<Array<{ _id: unknown; title?: string; originalTitle?: string }>>();

  let repaired = 0;
  for (const game of games) {
    const title = repairedTitle(game.title || '', game.originalTitle || '');
    if (!title) continue;
    await TrackedGame.updateOne({ _id: game._id }, { $set: { title, cleanedTitle: title } });
    logger.info(`Repaired truncated title "${game.title || ''}" -> "${title}"`);
    repaired += 1;
  }
  return repaired;
}
