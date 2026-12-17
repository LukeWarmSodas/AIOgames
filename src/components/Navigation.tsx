'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ThemeToggle } from './ThemeToggle';

/** Each icon is a list of stroke paths on a 24x24 grid. */
const navItems = [
  { href: '/', label: 'Home', short: 'Home', description: 'Game discovery', icon: ['M3 11 12 4l9 7', 'M5 10v10h14V10'] },
  { href: '/tracking', label: 'Library', short: 'Library', description: 'NAS game library', icon: ['M4 4h7v7H4z', 'M13 4h7v7h-7z', 'M4 13h7v7H4z', 'M13 13h7v7h-7z'] },
  { href: '/updates', label: 'Updates', short: 'Updates', description: 'Game updates and downloads', icon: ['M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8', 'M10 20a2 2 0 0 0 4 0'] },
  { href: '/user/manage', label: 'Settings', short: 'Settings', description: 'Library preferences and notifications', icon: ['M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z', 'M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1'] },
  { href: '/admin', label: 'Maintenance', short: 'Maint.', description: 'Application maintenance', icon: ['M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z'] },
];

/** Nested pages (/updates/downloads) keep their section highlighted. */
function isCurrent(pathname: string, href: string): boolean {
  return pathname === href || (href !== '/' && pathname.startsWith(`${href}/`));
}

function NavIcon({ paths }: { paths: string[] }) {
  return (
    <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths.map(d => <path key={d} d={d} />)}
    </svg>
  );
}

export function Navigation() {
  const pathname = usePathname();

  return (
    <>
      <nav className="nav-glass sticky top-0 z-50">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex items-center justify-between h-16">
            <div className="flex items-center space-x-8">
              <h1 className="text-xl font-extrabold tracking-tight text-slate-900 dark:text-white">AIO Games</h1>
              <div className="hidden md:block">
                <div className="flex items-center gap-1">
                  {navItems.map(item => (
                    <Link
                      key={item.href}
                      href={item.href}
                      className={`px-3.5 py-2 rounded-xl text-sm font-semibold transition-colors duration-200 ${
                        isCurrent(pathname, item.href)
                          ? 'bg-primary-500/15 text-primary-700 dark:text-primary-300 border border-primary-500/30'
                          : 'border border-transparent text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-white/5 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                      title={item.description}
                      aria-current={isCurrent(pathname, item.href) ? 'page' : undefined}
                    >
                      {item.label}
                    </Link>
                  ))}
                </div>
              </div>
            </div>
            <ThemeToggle />
          </div>
        </div>
      </nav>

      {/* Phone: tab bar pinned to the bottom of the screen */}
      <nav
        aria-label="Main"
        className="md:hidden fixed bottom-0 inset-x-0 z-50 grid grid-cols-5 border-t border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-950/95 backdrop-blur-md pb-[env(safe-area-inset-bottom)]"
      >
        {navItems.map(item => {
          const active = isCurrent(pathname, item.href);
          return (
            <Link
              key={item.href}
              href={item.href}
              title={item.description}
              aria-current={active ? 'page' : undefined}
              className={`min-h-[56px] flex flex-col items-center justify-center gap-0.5 text-[11px] font-semibold transition-colors ${
                active
                  ? 'text-primary-600 dark:text-primary-400'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              <NavIcon paths={item.icon} />
              <span className="truncate max-w-full px-1">{item.short}</span>
            </Link>
          );
        })}
      </nav>
    </>
  );
}
