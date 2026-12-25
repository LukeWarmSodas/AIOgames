'use client';

import { useEffect, useRef, useState } from 'react';

export type HostCheck = {
  id: string;
  url: string;
  title: string;
  status: string;
  expiresAt: number | null;
  kind: 'datanodes' | 'assist';
  host: string;
  viewport: { width: number; height: number };
};

/**
 * A live picture of a download page open in the backend's browser. Clicks and
 * scrolls on it are forwarded, scaled to page pixels.
 */
export function HostCheckView({ check, onDone }: { check: HostCheck; onDone: () => void }) {
  const [frame, setFrame] = useState(0);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const imgRef = useRef<HTMLImageElement>(null);
  const base = `/api/datanodes/sessions/${encodeURIComponent(check.id)}`;

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const send = async (action: 'click' | 'scroll', body: object) => {
    if (busy) return;
    setBusy(true);
    try {
      await fetch(`${base}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      // The picture keeps refreshing; the user can click again.
    } finally {
      setBusy(false);
      setFrame(f => f + 1);
    }
  };

  const click = (event: React.MouseEvent<HTMLImageElement>) => {
    const rect = imgRef.current?.getBoundingClientRect();
    if (!rect) return;
    void send('click', {
      x: ((event.clientX - rect.left) / rect.width) * check.viewport.width,
      y: ((event.clientY - rect.top) / rect.height) * check.viewport.height,
    });
  };

  const cancel = async () => {
    await fetch(`${base}/cancel`, { method: 'POST' }).catch(() => undefined);
    onDone();
  };

  const secondsLeft = check.expiresAt ? Math.max(0, Math.round(check.expiresAt - now / 1000)) : null;
  const button = 'px-2.5 py-1 text-sm rounded-md border border-slate-300 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-800';

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="font-semibold truncate">{check.title || `${check.host} download`}</h2>
          <p className="text-xs text-slate-500 truncate">{check.url}</p>
        </div>
        <div className="flex items-center gap-2">
          {secondsLeft !== null && (
            <span className="text-sm tabular-nums text-amber-600 dark:text-amber-400">
              {Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, '0')}
            </span>
          )}
          <button onClick={() => send('scroll', { dy: -300 })} className={button} aria-label="Scroll the page up">▲</button>
          <button onClick={() => send('scroll', { dy: 300 })} className={button} aria-label="Scroll the page down">▼</button>
          <button onClick={cancel} className={button}>
            {check.kind === 'assist' ? 'Cancel' : 'Skip (try the next link)'}
          </button>
        </div>
      </div>
      {check.status === 'starting' ? (
        <div
          className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 flex items-center justify-center text-sm text-slate-500"
          style={{ aspectRatio: `${check.viewport.width} / ${check.viewport.height}` }}
        >
          Opening the page… this can take up to a minute.
        </div>
      ) : (
      /* eslint-disable-next-line @next/next/no-img-element -- live screenshot, not a static asset */
      <img
        ref={imgRef}
        src={`${base}/screen?f=${frame}`}
        onLoad={() => setTimeout(() => setFrame(f => f + 1), 700)}
        onError={() => setTimeout(() => setFrame(f => f + 1), 2000)}
        onClick={click}
        alt={`Live view of the ${check.host} page`}
        className={`w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-200 dark:bg-slate-800 ${busy ? 'cursor-wait' : 'cursor-pointer'}`}
        style={{ aspectRatio: `${check.viewport.width} / ${check.viewport.height}` }}
      />
      )}
    </div>
  );
}
