import Link from 'next/link';
import { redirect } from 'next/navigation';
import { findIGDBGameByTitle } from '../../utils/igdb';
import { cleanGameTitle } from '../../utils/steamApi';
import { calculateGameSimilarity } from '../../utils/titleMatching';

export const dynamic = 'force-dynamic';

/**
 * /igdb?title=...&src=... — where a feed card with no Steam app ID links.
 * Finds the game on IGDB and opens its page: the Steam page when IGDB maps it
 * to a Steam app, otherwise the IGDB-backed page. With no confident match it
 * says so and offers the source post.
 */
export default async function IgdbLookupPage({
  searchParams,
}: {
  searchParams: Promise<{ title?: string; src?: string }>;
}) {
  const { title = '', src = '' } = await searchParams;
  const cleaned = cleanGameTitle(title) || title.trim();
  const match = cleaned ? await findIGDBGameByTitle(cleaned, calculateGameSimilarity) : null;
  if (match?.steamAppId) redirect(`/appid/${match.steamAppId}`);
  if (match) redirect(`/appid/igdb-${match.id}`);

  // Only ever link to a real web page, never to javascript: or another scheme.
  const sourceLink = /^https?:\/\//i.test(src) ? src : '';
  return (
    <div className="mx-auto max-w-xl px-4 py-16 text-center">
      <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100">No game page found</h1>
      <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
        IGDB has no close match for <strong>{cleaned || 'this release'}</strong>.
      </p>
      <div className="mt-6 flex justify-center gap-3">
        {sourceLink && (
          <a href={sourceLink} target="_blank" rel="noopener noreferrer" className="btn-glass text-sm">
            Open source post
          </a>
        )}
        <Link href="/" className="btn-glass text-sm">Back to home</Link>
      </div>
    </div>
  );
}
