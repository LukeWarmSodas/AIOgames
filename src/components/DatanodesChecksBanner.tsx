'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';

/** "A DataNodes check needs you" bar, shown on every page while one is waiting. Assisted hosts have HostCheckPopup. */
export function DatanodesChecksBanner() {
  const pathname = usePathname();
  const [count, setCount] = useState(0);

  useEffect(() => {
    let stopped = false;
    const poll = async () => {
      try {
        const response = await fetch('/api/datanodes/pending', { cache: 'no-store' });
        if (!response.ok) return;
        const body = await response.json();
        if (!stopped) setCount((body.checks || []).filter((check: { kind?: string }) => check.kind !== 'assist').length);
      } catch {
        // Backend restarting; try again next tick.
      }
    };
    void poll();
    const timer = setInterval(poll, 15_000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, []);

  if (!count || pathname === '/datanodes') return null;
  return (
    <div className="bg-amber-500 text-slate-950 text-sm">
      <div className="max-w-7xl mx-auto px-4 py-2 flex items-center justify-between gap-3">
        <span>
          🧩 {count === 1 ? 'A DataNodes download needs' : `${count} DataNodes downloads need`} you to tick
          Cloudflare&apos;s box.
        </span>
        <Link href="/datanodes" className="font-semibold underline whitespace-nowrap">
          Solve now
        </Link>
      </div>
    </div>
  );
}
