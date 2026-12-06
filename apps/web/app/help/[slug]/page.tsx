'use client';

import * as React from 'react';
import { HelpArticleView } from '@/components/help';

/** B3-2 — one help guide. The layout above already rejects unknown slugs; the view repeats the check defensively. */
export default function HelpArticlePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = React.use(params);
  return <HelpArticleView slug={slug} />;
}
