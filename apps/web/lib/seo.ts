import type { MetadataRoute } from 'next';

import { BRAND } from '@/lib/brand';
import { HELP_ARTICLES } from '@/lib/help-content';
import { LEGAL_NAV } from '@/lib/legal-copy';

/**
 * Stage B (B3-4 audit item P1-7) — the public site's search-engine surface.
 *
 * Everything here is DERIVED from the sources the pages themselves render
 * from, so the sitemap cannot drift from the routes that exist:
 *   - the handful of static public routes are listed explicitly below;
 *   - help guides come from `HELP_ARTICLES` (the same list `generateStaticParams`
 *     prerenders every `/help/[slug]` from);
 *   - legal pages come from `LEGAL_NAV`.
 *
 * What is deliberately NOT advertised:
 *   - authenticated routes (every page that renders `RequireAuth`: dashboard,
 *     strategies, scanner, setups, backtests, alerts, markets, trading,
 *     workbench, settings) — never in the sitemap, disallowed in robots.txt;
 *   - the auth flows (`/login`, `/register`, password reset/recovery, e-mail
 *     verification) — never in the sitemap, disallowed in robots.txt;
 *   - the same-origin `/api/*` rewrite — disallowed in robots.txt.
 * Crawlers cannot read user data either way (those pages render a client-gated
 * shell without a session), but not advertising them is the right default.
 *
 * `app/robots.ts` and `app/sitemap.ts` are thin wrappers over this module so
 * the behaviour is unit-testable without a Next build.
 */

/** Production origin without a trailing slash (see `BRAND.siteUrl`). */
export const SITE_URL: string = BRAND.siteUrl;

/** Static public routes (no dynamic segment). */
export const PUBLIC_STATIC_ROUTES = ['/', '/pricing', '/help', '/support'] as const;

/** `/legal/<page>` for every page the legal navigation lists. */
export const LEGAL_ROUTES: readonly string[] = LEGAL_NAV.map((item) => item.href);

/** `/help/<slug>` for every published guide. */
export const HELP_ROUTES: readonly string[] = HELP_ARTICLES.map((article) => `/help/${article.slug}`);

/** Every route that may appear in the sitemap. */
export const PUBLIC_ROUTES: readonly string[] = [...PUBLIC_STATIC_ROUTES, ...HELP_ROUTES, ...LEGAL_ROUTES];

/** Top-level prefixes of authenticated pages (render `RequireAuth`). Never advertised. */
export const PRIVATE_ROUTE_PREFIXES = [
  '/dashboard',
  '/strategies',
  '/scanner',
  '/setups',
  '/backtests',
  '/alerts',
  '/markets',
  '/trading',
  '/workbench',
  '/settings',
] as const;

/** Sign-in / sign-up / account-recovery pages. Never advertised. */
export const AUTH_ROUTE_PREFIXES = ['/login', '/register', '/forgot-password', '/reset-password', '/verify-email'] as const;

/** Everything `robots.txt` disallows: the API rewrite, authenticated pages, auth flows. */
export const DISALLOWED_PREFIXES: readonly string[] = ['/api/', ...PRIVATE_ROUTE_PREFIXES, ...AUTH_ROUTE_PREFIXES];

/** `true` when `path` is a route that must never be advertised to crawlers. A prefix matches with or without its trailing slash (`/api` ≡ `/api/`). */
export function isNonPublicPath(path: string): boolean {
  return DISALLOWED_PREFIXES.some((prefix) => {
    const bare = prefix.replace(/\/$/, '');
    return path === bare || path.startsWith(bare + '/') || path === prefix;
  });
}

/**
 * Absolute production URL for a site-relative path. `'/'` maps to the bare
 * origin with one trailing slash (`https://www.veltrixeye.com/`), every other
 * path keeps its form. Throws on anything that is not a site-relative path so
 * a typo can never silently produce an off-site canonical or sitemap entry.
 */
export function absoluteUrl(path: string): string {
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new Error(`absoluteUrl: expected a site-relative path starting with a single '/', got ${JSON.stringify(path)}`);
  }
  return path === '/' ? `${SITE_URL}/` : `${SITE_URL}${path}`;
}

export type ChangeFrequency = NonNullable<MetadataRoute.Sitemap[number]['changeFrequency']>;

export interface PublicSitemapEntry {
  path: string;
  changeFrequency: ChangeFrequency;
  priority: number;
}

const STATIC_ENTRIES: Record<(typeof PUBLIC_STATIC_ROUTES)[number], Omit<PublicSitemapEntry, 'path'>> = {
  '/': { changeFrequency: 'weekly', priority: 1 },
  '/pricing': { changeFrequency: 'weekly', priority: 0.8 },
  '/help': { changeFrequency: 'weekly', priority: 0.7 },
  '/support': { changeFrequency: 'monthly', priority: 0.5 },
};

/** The sitemap as site-relative paths, before the origin is attached. */
export function publicSitemapEntries(): PublicSitemapEntry[] {
  const statics = PUBLIC_STATIC_ROUTES.map((path) => ({ path, ...STATIC_ENTRIES[path] }));
  const guides = HELP_ROUTES.map((path) => ({ path, changeFrequency: 'monthly' as const, priority: 0.6 }));
  const legal = LEGAL_ROUTES.map((path) => ({ path, changeFrequency: 'monthly' as const, priority: 0.3 }));
  return [...statics, ...guides, ...legal];
}

/** `app/sitemap.ts` body: public routes only, absolute production URLs. */
export function buildSitemap(now: Date = new Date()): MetadataRoute.Sitemap {
  return publicSitemapEntries().map((entry) => ({
    url: absoluteUrl(entry.path),
    lastModified: now,
    changeFrequency: entry.changeFrequency,
    priority: entry.priority,
  }));
}

/** `app/robots.ts` body: allow the public site, disallow private/auth/API, point at the sitemap. */
export function buildRobots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: [...DISALLOWED_PREFIXES],
      },
    ],
    sitemap: absoluteUrl('/sitemap.xml'),
    host: SITE_URL,
  };
}
