'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useNotification } from '../../../contexts/NotificationContext';
import RSSFeedManager from '../../../components/RSSFeedManager';
import { Jd2Panel } from '../../../components/Jd2Panel';

type SettingsForm = {
  notifyImmediately: boolean;
  telegramUsername: string;
  telegramChatId: string;
  telegramBotManagementEnabled: boolean;
  prioritize0xdeadcode: boolean;
  avoidOnlineFixes: boolean;
  avoidRepacks: boolean;
  preferRepacks: boolean;
  showRecentUploads: boolean;
};

const initialForm: SettingsForm = {
  notifyImmediately: true,
  telegramUsername: '',
  telegramChatId: '',
  telegramBotManagementEnabled: false,
  prioritize0xdeadcode: false,
  avoidOnlineFixes: false,
  avoidRepacks: false,
  preferRepacks: false,
  showRecentUploads: false,
};

export default function SettingsPage() {
  const router = useRouter();
  const { showSuccess, showError } = useNotification();
  const [form, setForm] = useState(initialForm);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [botInfo, setBotInfo] = useState<{ username: string; botLink: string } | null>(null);

  useEffect(() => {
    let mounted = true;
    Promise.all([
      fetch('/api/user/me').then(response => response.ok ? response.json() : Promise.reject(new Error('Failed to load settings'))),
      fetch('/api/telegram/bot-info').then(response => response.ok ? response.json() : null),
    ]).then(([data, info]) => {
      if (!mounted) return;
      const notifications = data.preferences?.notifications || {};
      const releaseGroups = data.preferences?.releaseGroups || {};
      const homepage = data.preferences?.homepage || {};
      setForm({
        notifyImmediately: notifications.notifyImmediately ?? true,
        telegramUsername: notifications.telegramUsername || '',
        telegramChatId: notifications.telegramChatId || '',
        telegramBotManagementEnabled: notifications.telegramBotManagementEnabled || false,
        prioritize0xdeadcode: releaseGroups.prioritize0xdeadcode || false,
        avoidOnlineFixes: releaseGroups.avoidOnlineFixes || false,
        avoidRepacks: releaseGroups.avoidRepacks || false,
        preferRepacks: releaseGroups.preferRepacks || false,
        showRecentUploads: homepage.showRecentUploads || false,
      });
      if (info) setBotInfo(info);
    }).catch(error => showError('Settings Error', error instanceof Error ? error.message : 'Failed to load settings'))
      .finally(() => mounted && setLoading(false));
    return () => { mounted = false; };
  }, [showError]);

  const setBoolean = (name: keyof SettingsForm, value: boolean) => {
    setForm(current => ({ ...current, [name]: value }));
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      const response = await fetch('/api/user/update', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'telegram',
          ...form,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Failed to save settings');
      showSuccess('Settings Saved', 'Shared library preferences were updated.');
      router.refresh();
    } catch (error) {
      showError('Save Failed', error instanceof Error ? error.message : 'Failed to save settings');
    } finally {
      setSaving(false);
    }
  };

  const testTelegram = async () => {
    try {
      const response = await fetch('/api/notifications/test-telegram', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: form.telegramUsername, chatId: form.telegramChatId }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Failed to send Telegram test');
      showSuccess('Telegram Test Sent', 'The test message was delivered.');
    } catch (error) {
      showError('Telegram Test Failed', error instanceof Error ? error.message : 'Failed to send Telegram test');
    }
  };

  if (loading) {
    return (
      <main className="min-h-screen bg-hero p-4 sm:p-6">
        <div className="max-w-3xl mx-auto text-sm text-slate-600 dark:text-slate-300">Loading settings...</div>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-hero px-4 pt-4 pb-32 sm:px-6 sm:pt-6 md:pb-28">
      <form className="max-w-3xl mx-auto space-y-6" onSubmit={save}>
        <header>
          <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-slate-900 dark:text-white">Settings</h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">Preferences apply to the shared NAS library.</p>
        </header>

        <SettingsGroup title="Notifications">
          <SwitchRow
            label="Send notifications immediately"
            hint="When updates are found"
            checked={form.notifyImmediately}
            onChange={value => setBoolean('notifyImmediately', value)}
          />
          <div className="px-4 py-4 space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block text-sm font-semibold text-slate-800 dark:text-slate-100">
                Telegram username
                <input value={form.telegramUsername} onChange={event => setForm(current => ({ ...current, telegramUsername: event.target.value }))} placeholder="@username" className="input-glass mt-1.5 block w-full min-h-[44px] px-3 py-2 font-normal text-slate-900 dark:text-white" />
              </label>
              <label className="block text-sm font-semibold text-slate-800 dark:text-slate-100">
                Telegram chat ID
                <input value={form.telegramChatId} onChange={event => setForm(current => ({ ...current, telegramChatId: event.target.value }))} placeholder="123456789" className="input-glass mt-1.5 block w-full min-h-[44px] px-3 py-2 font-normal text-slate-900 dark:text-white" />
              </label>
            </div>
            {botInfo && <p className="text-xs text-slate-500 dark:text-slate-400">Send <code>/start</code> to <a href={botInfo.botLink} target="_blank" rel="noopener noreferrer" className="text-primary-600 dark:text-primary-400 hover:underline">@{botInfo.username}</a> to get the chat ID.</p>}
            {form.telegramChatId && <button type="button" onClick={testTelegram} className="btn-glass text-sm min-h-[44px]">Test Telegram</button>}
          </div>
        </SettingsGroup>

        <SettingsGroup title="Discovery">
          <SwitchRow label="Always show recent uploads" checked={form.showRecentUploads} onChange={value => setBoolean('showRecentUploads', value)} />
          <SwitchRow label="Avoid online fixes" checked={form.avoidOnlineFixes} onChange={value => setForm(current => ({ ...current, avoidOnlineFixes: value, prioritize0xdeadcode: value ? false : current.prioritize0xdeadcode }))} />
          <SwitchRow label="Prefer 0xdeadcode releases for online fixes" checked={form.prioritize0xdeadcode} disabled={form.avoidOnlineFixes} onChange={value => setBoolean('prioritize0xdeadcode', value)} />
          <SwitchRow label="Avoid repacks" checked={form.avoidRepacks} disabled={form.preferRepacks} onChange={value => setBoolean('avoidRepacks', value)} />
          <SwitchRow label="Prefer repacks only" checked={form.preferRepacks} onChange={value => setForm(current => ({ ...current, preferRepacks: value, avoidRepacks: value ? false : current.avoidRepacks }))} />
        </SettingsGroup>

        <SettingsGroup title="JDownloader">
          <div className="px-4 py-4">
            <Jd2Panel />
          </div>
        </SettingsGroup>

        <SettingsGroup title="Feeds">
          <div className="px-4 py-4">
            <RSSFeedManager />
          </div>
        </SettingsGroup>

        <div className="fixed inset-x-0 bottom-16 md:bottom-0 z-30 border-t border-slate-200 dark:border-slate-800 bg-white/90 dark:bg-slate-900/90 backdrop-blur-md">
          <div className="max-w-3xl mx-auto flex gap-3 px-4 py-3 sm:px-6">
            <button type="submit" disabled={saving} className="btn-primary flex-1 sm:flex-none min-h-[48px] disabled:opacity-50">{saving ? 'Saving...' : 'Save Settings'}</button>
            <button type="button" onClick={() => router.push('/')} className="btn-glass min-h-[48px]">Close</button>
          </div>
        </div>
      </form>
    </main>
  );
}

function SettingsGroup({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="px-1 text-xs font-bold uppercase tracking-wider text-primary-600 dark:text-primary-300">{title}</h2>
      <div className="game-card overflow-hidden divide-y divide-slate-200 dark:divide-slate-700/70">
        {children}
      </div>
    </section>
  );
}

function SwitchRow({ label, hint, checked, disabled = false, onChange }: { label: string; hint?: string; checked: boolean; disabled?: boolean; onChange: (value: boolean) => void }) {
  return (
    <div className={`flex items-center gap-3 px-4 py-2 min-h-[56px] ${disabled ? 'opacity-50' : ''}`}>
      <div className="flex-1 min-w-0">
        <div className="text-sm font-semibold text-slate-800 dark:text-slate-100">{label}</div>
        {hint && <div className="text-xs text-slate-500 dark:text-slate-400">{hint}</div>}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className="flex-none flex items-center justify-center w-14 h-11 disabled:cursor-not-allowed"
      >
        <span className={`relative block w-12 h-7 rounded-full transition-colors ${checked ? 'bg-primary-500' : 'bg-slate-300 dark:bg-slate-600'}`}>
          <span className={`absolute top-1 left-1 h-5 w-5 rounded-full bg-white shadow transition-transform ${checked ? 'translate-x-5' : ''}`} />
        </span>
      </button>
    </div>
  );
}
