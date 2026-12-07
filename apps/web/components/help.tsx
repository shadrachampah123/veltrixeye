'use client';

/**
 * B3-2 — help centre views.
 *
 * Content lives in `lib/help-content.ts` (block model — no markdown parser, no
 * new dependency). The hub filters that content in the browser with a plain
 * substring search (`searchArticles`, exported so the test can pin it); the
 * article view renders one article with its section navigation, previous/next
 * links and the support route. Unknown slugs raise Next's not-found boundary.
 *
 * Nothing here calls the API: the help centre is public and static.
 */
import * as React from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { BRAND } from '@/lib/brand';
import { RISK_DISCLAIMERS } from '@/lib/legal-copy';
import {
  HELP_ARTICLES,
  HELP_FAQ,
  HELP_SECTIONS,
  articleBySlug,
  articlesInSection,
  sectionById,
  type HelpArticle,
  type HelpBlock,
} from '@/lib/help-content';
import { LinkButton } from '@/components/ui';

const CONTAINER = 'mx-auto max-w-6xl';
const LINK = 'text-signal-400 underline-offset-4 hover:underline';

/** Plain, deterministic search: every whitespace-separated term must appear in title, summary, keywords or section title. */
export function searchArticles(query: string, articles: readonly HelpArticle[] = HELP_ARTICLES): HelpArticle[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [...articles];
  return articles.filter((article) => {
    const haystack = `${article.title} ${article.summary} ${article.keywords ?? ''} ${sectionById(article.section).title}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

function normalise(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

export function HelpBlockView({ block }: { block: HelpBlock }) {
  switch (block.type) {
    case 'h':
      return <h2 className="mt-8 text-lg font-semibold text-ink-50">{block.text}</h2>;
    case 'p':
      return <p className="mt-3 text-sm leading-relaxed text-ink-200">{block.text}</p>;
    case 'steps':
      return (
        <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-sm leading-relaxed text-ink-200">
          {block.items.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ol>
      );
    case 'list':
      return (
        <ul className="mt-3 list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-ink-200">
          {block.items.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      );
    case 'note':
      return (
        <aside
          role="note"
          className={`mt-4 rounded-lg border p-4 text-sm leading-relaxed ${
            block.tone === 'warning' ? 'border-amber-450/40 bg-amber-450/10 text-ink-100' : 'border-info-450/40 bg-info-450/10 text-ink-100'
          }`}
        >
          {block.text}
        </aside>
      );
    case 'links':
      return (
        <ul className="mt-3 flex flex-wrap gap-2">
          {block.items.map((item) => (
            <li key={item.href + item.label}>
              <Link href={item.href} className="inline-block rounded-md border border-ink-700 bg-ink-800 px-3 py-1.5 text-sm text-ink-100 hover:border-signal-500/50 hover:text-ink-50">
                {item.label}
              </Link>
            </li>
          ))}
        </ul>
      );
    default:
      return null;
  }
}

/** Section → article index used on both the hub (as cards) and the article page (as a side navigation). */
export function HelpSectionIndex({ activeSlug, variant }: { activeSlug?: string; variant: 'cards' | 'nav' }) {
  return (
    <>
      {HELP_SECTIONS.map((section) => {
        const items = articlesInSection(section.id);
        if (variant === 'cards') {
          return (
            <section key={section.id} aria-labelledby={`help-section-${section.id}`} className="rounded-xl border border-ink-800 bg-ink-900/70 p-5">
              <h2 id={`help-section-${section.id}`} className="text-base font-semibold text-ink-50">
                {section.title}
              </h2>
              <p className="mt-1 text-sm leading-relaxed text-ink-300">{section.summary}</p>
              <ul className="mt-4 space-y-1.5">
                {items.map((article) => (
                  <li key={article.slug}>
                    <Link href={`/help/${article.slug}`} className="text-sm text-signal-400 underline-offset-4 hover:underline">
                      {article.title}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          );
        }
        return (
          <li key={section.id}>
            <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-300">{section.title}</h2>
            <ul className="mt-1.5 space-y-1">
              {items.map((article) => {
                const active = article.slug === activeSlug;
                return (
                  <li key={article.slug}>
                    <Link
                      href={`/help/${article.slug}`}
                      aria-current={active ? 'page' : undefined}
                      className={`block rounded-md px-2 py-1 text-sm ${active ? 'bg-ink-800 text-ink-50' : 'text-ink-300 hover:bg-ink-800/60 hover:text-ink-50'}`}
                    >
                      {article.title}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </li>
        );
      })}
    </>
  );
}

export function HelpHubView() {
  const [query, setQuery] = React.useState('');
  const results = React.useMemo(() => searchArticles(query), [query]);
  const searching = query.trim().length > 0;

  return (
    <>
      <section className="border-b border-ink-800/70 px-4 pb-12 pt-14 sm:px-6 sm:pt-20" aria-labelledby="help-title">
        <div className={`${CONTAINER} max-w-3xl text-center`}>
          <p className="text-xs font-semibold uppercase tracking-[0.18em] text-signal-400">Help centre</p>
          <h1 id="help-title" className="mt-4 text-3xl font-semibold tracking-tight text-ink-50 sm:text-4xl">
            How {BRAND.name} works, in plain words
          </h1>
          <p className="mt-4 text-base leading-relaxed text-ink-300">
            Guides for every page and workflow — accounts, strategies, the scanner, alerts, backtests, plans and billing. Written against the application as it
            ships today, so the instructions match what you see on screen.
          </p>
          <div className="mx-auto mt-8 max-w-xl">
            <label htmlFor="help-search" className="sr-only">
              Search the help centre
            </label>
            <input
              id="help-search"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search guides — e.g. password, scanner, webhook, GHS"
              autoComplete="off"
              className="w-full rounded-lg border border-ink-400 bg-ink-900 px-4 py-3 text-sm text-ink-50 placeholder:text-ink-300 focus:border-signal-500 focus:outline-none focus:ring-2 focus:ring-signal-500/30"
            />
            <p className="mt-2 text-xs text-ink-300" aria-live="polite">
              {searching ? `${results.length} ${results.length === 1 ? 'guide' : 'guides'} match “${query.trim()}”` : `${HELP_ARTICLES.length} guides in ${HELP_SECTIONS.length} sections`}
            </p>
          </div>
        </div>
      </section>

      <section className={`${CONTAINER} px-4 py-12 sm:px-6`} aria-label="Guides">
        {searching ? (
          results.length === 0 ? (
            <div className="rounded-xl border border-ink-800 bg-ink-900/70 p-8 text-center">
              <h2 className="text-lg font-semibold text-ink-50">No guides match that</h2>
              <p className="mt-2 text-sm text-ink-300">Try fewer or different words, browse the sections, or contact support.</p>
              <div className="mt-5 flex flex-wrap justify-center gap-3">
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  className="rounded-md border border-ink-700 bg-ink-800 px-4 py-2 text-sm font-medium text-ink-100 hover:text-ink-50"
                >
                  Clear search
                </button>
                <LinkButton href="/support" variant="secondary">
                  Contact support
                </LinkButton>
              </div>
            </div>
          ) : (
            <ul className="grid gap-4 md:grid-cols-2">
              {results.map((article) => (
                <li key={article.slug} className="rounded-xl border border-ink-800 bg-ink-900/70 p-5">
                  <p className="text-xs font-medium uppercase tracking-wider text-ink-300">{sectionById(article.section).title}</p>
                  <h2 className="mt-1 text-base font-semibold text-ink-50">
                    <Link href={`/help/${article.slug}`} className="hover:underline">
                      {article.title}
                    </Link>
                  </h2>
                  <p className="mt-2 text-sm leading-relaxed text-ink-300">{article.summary}</p>
                </li>
              ))}
            </ul>
          )
        ) : (
          <div className="grid gap-5 md:grid-cols-2">
            <HelpSectionIndex variant="cards" />
          </div>
        )}
      </section>

      <section className={`${CONTAINER} border-t border-ink-800/70 bg-ink-900/40 px-4 py-12 sm:px-6`} aria-labelledby="help-faq-title">
        <div className="grid gap-10 lg:grid-cols-[0.8fr_1.2fr]">
          <div>
            <h2 id="help-faq-title" className="text-2xl font-semibold tracking-tight text-ink-50">
              Frequently asked
            </h2>
            <p className="mt-3 text-base leading-relaxed text-ink-300">Short answers; each one links to the full guide.</p>
          </div>
          <div className="divide-y divide-ink-800 rounded-xl border border-ink-800 bg-ink-900/70">
            {HELP_FAQ.map((item) => (
              <details key={item.q} className="p-5">
                <summary className="cursor-pointer list-none text-sm font-semibold text-ink-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal-500 [&::-webkit-details-marker]:hidden">
                  {item.q}
                </summary>
                <p className="mt-3 text-sm leading-relaxed text-ink-300">{item.a}</p>
                <Link href={item.href} className={`mt-2 inline-block text-sm ${LINK}`}>
                  Read more
                </Link>
              </details>
            ))}
          </div>
        </div>
      </section>

      <section className={`${CONTAINER} px-4 py-12 sm:px-6`} aria-label="Still need help">
        <div className="flex flex-col items-start justify-between gap-4 rounded-xl border border-signal-500/30 bg-signal-600/5 p-6 sm:flex-row sm:items-center">
          <div>
            <h2 className="text-lg font-semibold text-ink-50">Could not find it here?</h2>
            <p className="mt-1 text-sm text-ink-300">
              Support is by e-mail at{' '}
              <a href={`mailto:${BRAND.supportEmail}`} className={LINK}>
                {BRAND.supportEmail}
              </a>
              . The support page explains what to include.
            </p>
          </div>
          <div className="flex flex-wrap gap-3">
            <LinkButton href="/support">Contact support</LinkButton>
            <LinkButton href="/pricing" variant="secondary">
              Plans &amp; pricing
            </LinkButton>
          </div>
        </div>
      </section>
    </>
  );
}

export function HelpArticleView({ slug }: { slug: string }) {
  const article = articleBySlug(slug);
  if (!article) notFound();
  const index = HELP_ARTICLES.findIndex((candidate) => candidate.slug === slug);
  const previous = index > 0 ? HELP_ARTICLES[index - 1] : undefined;
  const next = index >= 0 && index < HELP_ARTICLES.length - 1 ? HELP_ARTICLES[index + 1] : undefined;
  const section = sectionById(article.section);

  return (
    <>
      <article className={`${CONTAINER} px-4 py-10 sm:px-6 sm:py-14`} aria-labelledby={`help-${normalise(article.slug)}`}>
        <nav aria-label="Breadcrumb" className="text-xs text-ink-300">
          <ol className="flex flex-wrap items-center gap-1.5">
            <li>
              <Link href="/help" className="hover:text-ink-100 hover:underline">
                Help centre
              </Link>
            </li>
            <li aria-hidden="true">/</li>
            <li>
              <Link href="/help" className="hover:text-ink-100 hover:underline">
                {section.title}
              </Link>
            </li>
          </ol>
        </nav>
        <div className="mt-6 grid gap-10 lg:grid-cols-[1fr_280px]">
          <div className="max-w-3xl">
            <p className="text-xs font-semibold uppercase tracking-[0.18em] text-signal-400">{section.title}</p>
            <h1 id={`help-${normalise(article.slug)}`} className="mt-3 text-3xl font-semibold tracking-tight text-ink-50">
              {article.title}
            </h1>
            <p className="mt-3 text-base leading-relaxed text-ink-300">{article.summary}</p>
            <div className="mt-6 border-t border-ink-800 pt-2">
              {article.blocks.map((block, position) => (
                <HelpBlockView key={position} block={block} />
              ))}
            </div>

            <aside className="mt-10 rounded-xl border border-ink-800 bg-ink-900/60 p-5" aria-label="Risk note">
              <h2 className="text-sm font-semibold text-ink-50">Worth remembering</h2>
              <ul className="mt-2 space-y-1 text-xs leading-relaxed text-ink-300">
                {RISK_DISCLAIMERS.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
              <Link href="/legal/risk" className={`mt-2 inline-block text-xs ${LINK}`}>
                Full risk disclosure
              </Link>
            </aside>

            <nav aria-label="Guide pagination" className="mt-8 grid gap-3 sm:grid-cols-2">
              {previous ? (
                <Link href={`/help/${previous.slug}`} className="rounded-lg border border-ink-800 bg-ink-900/70 p-4 hover:border-ink-600">
                  <span className="block text-xs text-ink-300">Previous</span>
                  <span className="block text-sm font-medium text-ink-50">{previous.title}</span>
                </Link>
              ) : (
                <span />
              )}
              {next && (
                <Link href={`/help/${next.slug}`} className="rounded-lg border border-ink-800 bg-ink-900/70 p-4 text-right hover:border-ink-600">
                  <span className="block text-xs text-ink-300">Next</span>
                  <span className="block text-sm font-medium text-ink-50">{next.title}</span>
                </Link>
              )}
            </nav>

            <div className="mt-8 flex flex-wrap items-center gap-3 border-t border-ink-800 pt-6">
              <LinkButton href="/support" variant="secondary">
                Still stuck? Contact support
              </LinkButton>
              <Link href="/pricing" className={`text-sm ${LINK}`}>
                Plans &amp; pricing
              </Link>
            </div>
          </div>

          <nav aria-label="Help sections" className="lg:sticky lg:top-24 lg:self-start">
            <ul className="space-y-5 rounded-xl border border-ink-800 bg-ink-900/60 p-5">
              <HelpSectionIndex activeSlug={slug} variant="nav" />
            </ul>
          </nav>
        </div>
      </article>
    </>
  );
}
