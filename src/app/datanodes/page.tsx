'use client';

import { useCallback, useEffect, useState } from 'react';
import { HostCheckView, type HostCheck } from '../../components/HostCheckView';

/**
 * Download pages waiting for the user: DataNodes checks the resolver can't pass,
 * and BuzzHeavier / VikingFile pages (also shown in HostCheckPopup).
 *
 * The backend keeps a real browser open on the page; this shows a live
 * screenshot and forwards clicks on it (scaled to page pixels). Once the check
 * passes, the backend finishes the clicks and JD2 gets the file.
 */
export default function DatanodesChecksPage() {
  const [checks, setChecks] = useState<HostCheck[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    try {
      const response = await fetch('/api/datanodes/pending', { cache: 'no-store' });
      const body = await response.json();
      if (!response.ok) throw new Error(body?.detail || `HTTP ${response.status}`);
      setChecks(body.checks || []);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the checks.');
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(refresh, 3000);
    return () => clearInterval(timer);
  }, [refresh]);

  return (
    <main className="max-w-5xl mx-auto px-4 py-8 space-y-6">
      <header>
        <h1 className="text-2xl font-bold">Download checks</h1>
        <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
          Download pages that need you wait here. Click the picture as if it were the page: tick
          &quot;Verify you are human&quot;, or press BuzzHeavier&apos;s download button. AIOgames does the
          rest and sends the file to JD2.
        </p>
      </header>

      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      {loaded && !checks.length && !error && (
        <p className="text-slate-500">Nothing waiting. You&apos;ll get a Telegram message when a check needs you.</p>
      )}

      {checks.map(check => (
        <section
          key={check.id}
          className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white/70 dark:bg-slate-900/70 p-4"
        >
          <HostCheckView check={check} onDone={refresh} />
        </section>
      ))}
    </main>
  );
}
