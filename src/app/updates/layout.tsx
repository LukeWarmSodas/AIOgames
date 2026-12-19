'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

const TABS = [
  { href: '/updates', label: 'Game updates' },
  { href: '/updates/downloads', label: 'Downloads' },
];

export default function UpdatesLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();

  return (
    <>
      <nav aria-label="Updates sections" className="max-w-6xl mx-auto px-4 pt-6">
        <div className="flex gap-6 border-b border-slate-300 dark:border-slate-700">
          {TABS.map(tab => {
            const current = pathname === tab.href;
            return (
              <Link
                key={tab.href}
                href={tab.href}
                aria-current={current ? 'page' : undefined}
                className={`-mb-px border-b-2 py-3 text-sm font-medium ${
                  current
                    ? 'border-blue-600 text-blue-700 dark:border-blue-400 dark:text-blue-300'
                    : 'border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
                }`}
              >
                {tab.label}
              </Link>
            );
          })}
        </div>
      </nav>
      {children}
    </>
  );
}
