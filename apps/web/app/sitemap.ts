import type { MetadataRoute } from 'next';

import { buildSitemap } from '@/lib/seo';

/**
 * Stage B — `/sitemap.xml`. Public routes only (static pages, every published
 * help guide, every legal page), as absolute production URLs. Authenticated and
 * auth-flow routes are never listed — see `@/lib/seo` for the derivation.
 */
export default function sitemap(): MetadataRoute.Sitemap {
  return buildSitemap();
}
