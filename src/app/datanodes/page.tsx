'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

type Check = { id: string; url: string; title: string; status: string; expiresAt: number | null };
type Viewport = { width: number; height: number };

/**
 * Solve DataNodes' Cloudflare check by hand when the resolver can't pass it.
 *
 * The backend keeps a real browser open on the page; this shows a live
 * screenshot and forwards clicks on it (scaled to page pixels). Once the check
 * passes, the backend finishes the clicks and JD2 gets the file.
 */
export default function DatanodesChecksPage() {
  const [checks, setChecks] = useState<Check[]>([]);
  const [viewport, setViewport] = useState<Viewport>({ width: 1280, height: 900 });
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    try {
      const response = await fetch('/api/datanodes/pending', { cache: 'no-store' });
      const body = await response.json();
      if (!response.ok) throw new Error(body?.detail || `HTTP ${response.status}`);
      setChecks(body.checks || []);
      if (body.viewport) setViewport(body.viewport);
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
        <h1 className="text-2xl font-bold">DataNodes checks</h1>
        <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
          When Cloudflare won&apos;t let the resolver through, the page waits here. Click the
          &quot;Verify you are human&quot; box in the picture; AIOgames does the rest and sends the
          file to JD2.
        </p>
      </header>

      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      {loaded && !checks.length && !error && (
        <p className="text-slate-500">Nothing waiting. You&apos;ll get a Telegram message when a check needs you.</p>
      )}

      {checks.map(check => (
        <CheckView key={check.id} check={check} viewport={viewport} onDone={refresh} />
      ))}
    </main>
  );
}

function CheckView({ check, viewport, onDone }: { check: Check; viewport: Viewport; onDone: () => void }) {
  const [frame, setFrame] = useState(0);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const imgRef = useRef<HTMLImageElement>(null);

  // Refresh the picture about once a second; the next one loads only after the last.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const click = async (event: React.MouseEvent<HTMLImageElement>) => {
    const img = imgRef.current;
    if (!img || busy) return;
    const rect = img.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * viewport.width;
    const y = ((event.clientY - rect.top) / rect.height) * viewport.height;
    setBusy(true);
    try {
      await fetch(`/api/datanodes/sessions/${encodeURIComponent(check.id)}/click`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ x, y }),
      });
    } finally {
      setBusy(false);
      setFrame(f => f + 1);
    }
  };

  const skip = async () => {
    await fetch(`/api/datanodes/sessions/${encodeURIComponent(check.id)}/cancel`, { method: 'POST' });
    onDone();
  };

  const secondsLeft = check.expiresAt ? Math.max(0, Math.round(check.expiresAt - now / 1000)) : null;

  return (
    <section className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white/70 dark:bg-slate-900/70 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="font-semibold truncate">{check.title || 'DataNodes download'}</h2>
          <p className="text-xs text-slate-500 truncate">{check.url}</p>
        </div>
        <div className="flex items-center gap-3">
          {secondsLeft !== null && (
            <span className="text-sm tabular-nums text-amber-600 dark:text-amber-400">
              {Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, '0')} left
            </span>
          )}
          <button
            onClick={skip}
            className="px-3 py-1.5 text-sm rounded-md border border-slate-300 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            Skip (try the next link)
          </button>
        </div>
      </div>
      {/* eslint-disable-next-line @next/next/no-img-element -- live screenshot, not a static asset */}
      <img
        ref={imgRef}
        src={`/api/datanodes/sessions/${encodeURIComponent(check.id)}/screen?f=${frame}`}
        onLoad={() => setTimeout(() => setFrame(f => f + 1), 900)}
        onError={() => setTimeout(() => setFrame(f => f + 1), 2500)}
        onClick={click}
        alt="Live view of the DataNodes page"
        className={`w-full rounded border border-slate-300 dark:border-slate-700 ${busy ? 'cursor-wait' : 'cursor-pointer'}`}
        style={{ aspectRatio: `${viewport.width} / ${viewport.height}` }}
      />
    </section>
  );
}
