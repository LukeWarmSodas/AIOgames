'use client';

import { usePathname } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNotification } from '../contexts/NotificationContext';
import { HostCheckView, type HostCheck } from './HostCheckView';

/** Fired by the "Send to JD2" buttons, so the window opens without waiting for the next slow poll. */
export const JD2_SEND_EVENT = 'aio:jd2-send';
const FAST_MS = 1_500;
const SLOW_MS = 10_000;

const HINTS: Record<string, string> = {
  BuzzHeavier: 'Press "Download File" or "Copy download link" on the page.',
  VikingFile: 'Tick "Verify you are human" on the page.',
};

/**
 * Picture-in-picture window for BuzzHeavier and VikingFile: the page is open in
 * the backend's browser, the user clicks, and the file goes to JD2.
 */
export function HostCheckPopup() {
  const pathname = usePathname();
  const { showSuccess } = useNotification();
  const [checks, setChecks] = useState<HostCheck[]>([]);
  const [small, setSmall] = useState(false);
  const fastUntil = useRef(0);
  const shown = useRef(new Map<string, HostCheck>());

  const refresh = useCallback(async () => {
    try {
      const response = await fetch('/api/datanodes/pending', { cache: 'no-store' });
      if (!response.ok) return;
      const body = await response.json();
      const open = ((body.checks || []) as HostCheck[]).filter(check => check.kind === 'assist');
      const gone = [...shown.current.values()].filter(check => !open.some(other => other.id === check.id));
      shown.current = new Map(open.map(check => [check.id, check]));
      setChecks(open);
      for (const check of gone) {
        const session = await fetch(`/api/datanodes/sessions/${encodeURIComponent(check.id)}`, { cache: 'no-store' })
          .then(r => (r.ok ? r.json() : null))
          .catch(() => null);
        if (session?.status === 'resolved') {
          showSuccess(`Got the ${check.host} link`, `${check.title || 'The file'} is on its way to JDownloader.`);
        }
      }
    } catch {
      // Backend restarting; try again next tick.
    }
  }, [showSuccess]);

  // Keep the timer stable when the notification context re-renders.
  const latest = useRef(refresh);
  useEffect(() => { latest.current = refresh; }, [refresh]);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      clearTimeout(timer);
      await latest.current();
      if (stopped) return;
      clearTimeout(timer);
      const fast = shown.current.size > 0 || Date.now() < fastUntil.current;
      timer = setTimeout(tick, fast ? FAST_MS : SLOW_MS);
    };
    const onSend = () => {
      fastUntil.current = Date.now() + 60_000;
      setSmall(false);
      void tick();
    };
    void tick();
    window.addEventListener(JD2_SEND_EVENT, onSend);
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener(JD2_SEND_EVENT, onSend);
    };
  }, []);

  const check = checks[0];
  if (!check || pathname === '/datanodes') return null;
  return (
    <div
      role="dialog"
      aria-label={`${check.host} page`}
      className="fixed right-4 bottom-20 md:bottom-4 w-[min(620px,calc(100vw-2rem))] rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden"
      // Above the download-links dropdown (99999).
      style={{ zIndex: 100000 }}
      // The dropdown closes on outside clicks; this window isn't "outside".
      onMouseDown={event => event.nativeEvent.stopPropagation()}
    >
      <div className="flex items-center justify-between gap-3 px-3 py-2 bg-amber-500 text-slate-950 text-sm">
        <span className="min-w-0">
          <strong>{check.host}</strong>
          {checks.length > 1 && ` (1 of ${checks.length})`}: {HINTS[check.host] || 'This page needs a click.'}
        </span>
        <button onClick={() => setSmall(value => !value)} className="font-semibold underline whitespace-nowrap">
          {small ? 'Show' : 'Minimise'}
        </button>
      </div>
      {!small && (
        <div className="p-3">
          <HostCheckView key={check.id} check={check} onDone={refresh} />
        </div>
      )}
    </div>
  );
}
