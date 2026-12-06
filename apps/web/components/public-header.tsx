'use client';

/**
 * B3-2 — public site header.
 *
 * Client component for two reasons only: `usePathname` marks the current
 * section (aria-current) and `useAuth` swaps the call to action for a signed-in
 * visitor ("Open dashboard" instead of "Sign in"). It performs no data
 * fetching of its own — the auth context is already mounted by the root layout —
 * and the page itself stays a statically rendered server component.
 *
 * The mobile menu is a native `<details>` disclosure: operable by keyboard and
 * assistive technology without JavaScript state.
 */
import * as React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { BRAND } from '@/lib/brand';
import { useAuth } from '@/components/auth-context';
import { buttonClass } from '@/components/ui';
import { PUBLIC_NAV } from '@/components/public-footer';

const LINK_CLASS =
  'rounded-md px-3 py-2 text-sm font-medium text-ink-300 transition-colors hover:text-ink-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal-500';

function isActive(pathname: string | null, href: string): boolean {
  if (!pathname) return false;
  return href === '/' ? pathname === '/' : pathname === href || pathname.startsWith(`${href}/`);
}

function Cta() {
  const { user, loading } = useAuth();
  if (loading) return <span className="inline-block h-9 w-28 rounded-md bg-ink-800" aria-hidden="true" />;
  if (user) {
    return (
      <Link href="/dashboard" className={buttonClass('primary')}>
        Open dashboard
      </Link>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <Link href="/login" className={buttonClass('ghost')}>
        Sign in
      </Link>
      <Link href="/register" className={buttonClass('primary')}>
        Get started
      </Link>
    </div>
  );
}

export function PublicHeader() {
  const pathname = usePathname();
  // The mobile disclosure is native (<details>); close it after a navigation so the panel
  // does not stay open over the next page.
  const menuRef = React.useRef<HTMLDetailsElement>(null);
  const closeMenu = () => {
    const menu = menuRef.current;
    if (menu) menu.open = false;
  };
  return (
    <header className="sticky top-0 z-20 border-b border-ink-800/80 bg-ink-950/85 backdrop-blur">
      <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
        <Link href="/" className="flex items-center gap-2.5 rounded-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal-500">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-signal-600 font-mono text-xs font-bold text-white">
            {BRAND.short}
          </span>
          <span className="text-sm font-semibold text-ink-50">{BRAND.name}</span>
        </Link>

        <nav aria-label="Site" className="hidden items-center gap-1 md:flex">
          <Link href="/" className={`${LINK_CLASS} ${isActive(pathname, '/') ? 'text-ink-50' : ''}`} aria-current={isActive(pathname, '/') ? 'page' : undefined}>
            Overview
          </Link>
          {PUBLIC_NAV.map((item) => {
            const active = isActive(pathname, item.href);
            return (
              <Link key={item.href} href={item.href} className={`${LINK_CLASS} ${active ? 'text-ink-50' : ''}`} aria-current={active ? 'page' : undefined}>
                {item.label}
              </Link>
            );
          })}
        </nav>

        <div className="hidden md:block">
          <Cta />
        </div>

        <details ref={menuRef} className="relative md:hidden">
          <summary
            className="cursor-pointer list-none rounded-md border border-ink-700 bg-ink-800 px-3 py-2 text-sm font-medium text-ink-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal-500 [&::-webkit-details-marker]:hidden"
            aria-label="Open menu"
          >
            Menu
          </summary>
          <div className="absolute right-0 mt-2 w-60 rounded-lg border border-ink-700 bg-ink-900 p-2 shadow-lg shadow-black/40" onClick={closeMenu}>
            <nav aria-label="Mobile" className="flex flex-col">
              <Link href="/" className={`${LINK_CLASS} ${isActive(pathname, '/') ? 'bg-ink-800 text-ink-50' : ''}`} aria-current={isActive(pathname, '/') ? 'page' : undefined}>
                Overview
              </Link>
              {PUBLIC_NAV.map((item) => {
                const active = isActive(pathname, item.href);
                return (
                  <Link key={item.href} href={item.href} className={`${LINK_CLASS} ${active ? 'bg-ink-800 text-ink-50' : ''}`} aria-current={active ? 'page' : undefined}>
                    {item.label}
                  </Link>
                );
              })}
            </nav>
            <div className="mt-2 border-t border-ink-800 pt-2">
              <Cta />
            </div>
          </div>
        </details>
      </div>
    </header>
  );
}
