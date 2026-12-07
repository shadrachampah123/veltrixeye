import * as React from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { HELP_ARTICLES, articleBySlug, sectionById } from '@/lib/help-content';

/**
 * B3-2 — per-guide metadata for /help/[slug]. Every published slug is
 * prerendered; an unknown slug raises the not-found boundary here, before the
 * route file renders. Title and description come from the article itself.
 */
export function generateStaticParams(): Array<{ slug: string }> {
  return HELP_ARTICLES.map((article) => ({ slug: article.slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const article = articleBySlug(slug);
  if (!article) return { title: 'Guide not found' };
  return {
    title: article.title,
    description: `${article.summary} (${sectionById(article.section).title}).`,
    alternates: { canonical: `/help/${slug}` },
  };
}

export default async function HelpArticleLayout({ children, params }: { children: React.ReactNode; params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!articleBySlug(slug)) notFound();
  return <>{children}</>;
}
