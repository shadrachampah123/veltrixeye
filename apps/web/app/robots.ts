import type { MetadataRoute } from 'next';

import { buildRobots } from '@/lib/seo';

/**
 * Stage B — `/robots.txt`. Public site allowed; authenticated pages, auth flows
 * and the `/api/*` rewrite disallowed; sitemap on the production origin. The
 * lists live in `@/lib/seo` next to the sitemap so the two cannot disagree.
 */
export default function robots(): MetadataRoute.Robots {
  return buildRobots();
}
