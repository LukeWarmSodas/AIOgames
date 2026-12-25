'use client';

import { useCallback, useEffect, useState } from 'react';

type Status = {
  enabled: boolean;
  state: string;
  detail: string;
  version: number | null;
  downloadRoot: string;
  /** "connected", "signing in" or "failed: <reason>"; null without credentials. */
  myjd: string | null;
};
type Account = {
  uuid: string;
  hostname?: string;
  username?: string;
  valid?: boolean;
  enabled?: boolean;
  errorString?: string | null;
  statusString?: string | null;
};
type Captcha = { id: string; hoster?: string; explain?: string; link?: string; image: string | null };

const STATE_STYLE: Record<string, string> = {
  running: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  error: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
  unresponsive: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
};
const INPUT = 'mt-1 block w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-md bg-white dark:bg-slate-800';

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/jd2/${path}`, {
    cache: 'no-store',
    ...init,
    headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(typeof data.detail === 'string' ? data.detail : `Request failed (${response.status})`);
  }
  return data as T;
}

/**
 * Status, premium accounts and captchas for the JDownloader built into this
 * container. It has no window of its own, so this is the only place to do it.
 */
export function Jd2Panel() {
  const [status, setStatus] = useState<Status | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [captchas, setCaptchas] = useState<Captcha[]>([]);
  const [hosters, setHosters] = useState<string[]>([]);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [form, setForm] = useState({ hoster: '', username: '', password: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const running = status?.state === 'running';

  const refresh = useCallback(async () => {
    try {
      const next = await api<Status>('status');
      setStatus(next);
      if (next.state !== 'running') return;
      const [a, c] = await Promise.all([
        api<{ accounts: Account[] }>('accounts'),
        api<{ captchas: Captcha[] }>('captchas'),
      ]);
      setAccounts(a.accounts);
      setCaptchas(c.captchas);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reach JDownloader');
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 10_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    if (!running) return;
    api<{ hosters: string[] }>('hosters').then(d => setHosters(d.hosters)).catch(() => {});
  }, [running]);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await action();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  };

  const post = (path: string, body?: unknown) =>
    api(path, { method: 'POST', body: body ? JSON.stringify(body) : undefined });

  if (!status) return <p className="text-sm text-slate-500">{error || 'Checking JDownloader...'}</p>;
  if (!status.enabled) {
    return <p className="text-sm text-slate-600 dark:text-slate-300">Turned off. Set <code>JD2_LOCAL_ENABLED=true</code> to use it.</p>;
  }

  return (
    <div className="space-y-5 text-sm text-slate-700 dark:text-slate-300">
      <div className="flex flex-wrap items-center gap-3">
        <span className={`px-2 py-1 rounded font-medium ${STATE_STYLE[status.state] || 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200'}`}>{status.state}</span>
        {status.version && <span>Revision {status.version}</span>}
        {status.downloadRoot && <span>Saves to <code>{status.downloadRoot}</code></span>}
        <button type="button" disabled={busy} onClick={() => run(() => post('restart'))} className="px-3 py-1 border border-slate-300 dark:border-slate-600 rounded-md disabled:opacity-50">Restart</button>
      </div>
      {status.detail && <p>{status.detail}</p>}
      {running && status.myjd && (
        <p>MyJDownloader: {status.myjd}{status.myjd.startsWith('failed') ? '. Check MYJD_EMAIL and MYJD_PASSWORD.' : ''}</p>
      )}
      {error && <p role="alert" className="text-red-600 dark:text-red-400">{error}</p>}

      {running && captchas.length > 0 && (
        <div className="space-y-3">
          <h3 className="font-semibold">Waiting for a captcha</h3>
          {captchas.map(captcha => (
            <div key={captcha.id} className="space-y-2 rounded-md border border-slate-200 dark:border-slate-700 p-3">
              <p>{captcha.hoster}{captcha.explain ? `: ${captcha.explain}` : ''}</p>
              {captcha.image ? (
                <div className="flex flex-wrap items-center gap-2">
                  {/* eslint-disable-next-line @next/next/no-img-element -- inline data URI */}
                  <img src={captcha.image} alt={`Captcha from ${captcha.hoster || 'hoster'}`} className="max-h-32 rounded bg-white" />
                  <input aria-label="Captcha answer" value={answers[captcha.id] || ''} onChange={e => setAnswers(a => ({ ...a, [captcha.id]: e.target.value }))} onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }} className="px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-md bg-white dark:bg-slate-800" />
                  <button type="button" disabled={busy || !answers[captcha.id]} onClick={() => run(() => post(`captchas/${captcha.id}/solve`, { answer: answers[captcha.id] }))} className="px-3 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-md disabled:opacity-50">Solve</button>
                </div>
              ) : (
                <p>This one needs a real browser and cannot be solved here. Skip it and try a different host.</p>
              )}
              <button type="button" disabled={busy} onClick={() => run(() => post(`captchas/${captcha.id}/skip`))} className="px-3 py-1 border border-slate-300 dark:border-slate-600 rounded-md disabled:opacity-50">Skip</button>
            </div>
          ))}
        </div>
      )}

      {running && (
        <div className="space-y-3">
          <h3 className="font-semibold">Premium accounts</h3>
          {accounts.length === 0 && <p>None added.</p>}
          {accounts.map(account => (
            <div key={account.uuid} className="flex flex-wrap items-center gap-3">
              <span className="font-medium">{account.hostname}</span>
              <span>{account.username}</span>
              <span className={account.valid ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'}>{account.valid ? 'Valid' : account.errorString || account.statusString || 'Not valid'}</span>
              <button type="button" disabled={busy} onClick={() => run(() => api(`accounts/${account.uuid}`, { method: 'DELETE' }))} className="underline disabled:opacity-50">Remove</button>
            </div>
          ))}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label>Host
              <input list="jd2-hosters" value={form.hoster} onChange={e => setForm(f => ({ ...f, hoster: e.target.value }))} placeholder="rapidgator.net" className={INPUT} />
              <datalist id="jd2-hosters">{hosters.map(hoster => <option key={hoster} value={hoster} />)}</datalist>
            </label>
            <label>Username
              <input autoComplete="off" value={form.username} onChange={e => setForm(f => ({ ...f, username: e.target.value }))} className={INPUT} />
            </label>
            <label>Password
              <input type="password" autoComplete="new-password" value={form.password} onChange={e => setForm(f => ({ ...f, password: e.target.value }))} className={INPUT} />
            </label>
          </div>
          <button type="button" disabled={busy || !form.hoster || !form.username || !form.password} onClick={() => run(async () => { await post('accounts', form); setForm({ hoster: '', username: '', password: '' }); })} className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-md disabled:opacity-50">Add account</button>
        </div>
      )}
    </div>
  );
}
