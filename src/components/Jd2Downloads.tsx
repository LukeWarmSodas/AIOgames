'use client';

import { useEffect, useState } from 'react';

type Download = {
  id: string;
  name: string;
  state: 'checking' | 'unavailable' | 'duplicate' | 'waiting' | 'downloading' | 'finished';
  status: string;
  bytesLoaded: number;
  bytesTotal: number;
  speed: number;
  eta: number;
  saveTo: string;
};

const FINISHED_SHOWN = 30;
const LABEL: Record<Download['state'], string> = {
  checking: 'Checking links',
  unavailable: 'Unavailable',
  duplicate: 'Already added',
  waiting: 'Waiting',
  downloading: 'Downloading',
  finished: 'Finished',
};

function size(bytes: number): string {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const power = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** power).toFixed(power > 1 ? 1 : 0)} ${units[power]}`;
}

function duration(seconds: number): string {
  if (seconds <= 0) return '';
  const minutes = Math.ceil(seconds / 60);
  return minutes < 60 ? `${minutes} min left` : `${Math.floor(minutes / 60)} h ${minutes % 60} min left`;
}

/**
 * Live view of everything in the built-in JDownloader, including sends for
 * games that are not tracked (those have no AutoDownloadJob to show).
 */
export function Jd2Downloads() {
  const [downloads, setDownloads] = useState<Download[]>([]);
  const [problem, setProblem] = useState('');
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;

    const poll = async () => {
      let delay = 15_000;
      try {
        const response = await fetch('/api/jd2/downloads', { cache: 'no-store' });
        const data = await response.json().catch(() => ({}));
        if (cancelled) return;
        if (response.ok) {
          const rows: Download[] = data.downloads || [];
          setDownloads(rows);
          setProblem('');
          if (rows.some(row => ['checking', 'waiting', 'downloading'].includes(row.state))) delay = 4_000;
        } else {
          setDownloads([]);
          setProblem(response.status === 503
            ? 'The built-in JDownloader is turned off.'
            : 'JDownloader is not responding. It may still be starting.');
        }
      } catch {
        if (!cancelled) setProblem('Could not reach the server.');
      }
      if (cancelled) return;
      setLoaded(true);
      timer = window.setTimeout(() => void poll(), delay);
    };

    void poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  const active = downloads.filter(row => row.state !== 'finished');
  const finished = downloads.filter(row => row.state === 'finished').slice(0, FINISHED_SHOWN);
  const rows = [...active, ...finished];

  return (
    <section aria-label="Download list" className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 p-4">
      {problem && <p className="text-sm text-amber-700 dark:text-amber-300">{problem}</p>}
      {!problem && !rows.length && (
        <p className="text-sm text-slate-600 dark:text-slate-300">
          {loaded ? 'Nothing here yet. Use "Send to JD2" on a game to start a download.' : 'Loading downloads...'}
        </p>
      )}
      <ul className="space-y-4">
        {rows.map(row => {
          const percent = row.bytesTotal ? Math.min(100, Math.floor((row.bytesLoaded / row.bytesTotal) * 100)) : 0;
          const detail = row.state === 'downloading'
            ? [`${size(row.bytesLoaded) || '0 B'} of ${size(row.bytesTotal)}`, row.speed ? `${size(row.speed)}/s` : '', duration(row.eta)]
            : row.state === 'finished'
              ? [size(row.bytesTotal), row.saveTo]
              : [row.status, size(row.bytesTotal)];
          return (
            <li key={row.id} className="text-sm">
              <div className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 truncate font-medium text-slate-800 dark:text-slate-100" title={row.name}>{row.name}</span>
                <span className="shrink-0 text-slate-600 dark:text-slate-300">
                  {LABEL[row.state]}{row.state === 'downloading' && row.bytesTotal ? ` ${percent}%` : ''}
                </span>
              </div>
              {row.state === 'downloading' && (
                <div role="progressbar" aria-label={row.name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="mt-1 h-1.5 overflow-hidden rounded bg-slate-200 dark:bg-slate-700">
                  <div className="h-full bg-blue-600" style={{ width: `${percent}%` }} />
                </div>
              )}
              <p className="mt-0.5 break-words text-xs text-slate-500 dark:text-slate-400">{detail.filter(Boolean).join(' · ')}</p>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
