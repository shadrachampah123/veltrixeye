'use client';

import * as React from 'react';
import { PublicPage } from '@/components/public-page';
import { LandingView } from '@/components/landing';

/**
 * B3-2 — public landing page (`/`), replacing the former client redirector.
 *
 * Static marketing content only: no session read, no API call, no account or
 * billing data. The signed-in visitor still gets a direct route into the
 * product through the header's "Open dashboard" call to action; the hero and
 * every other link are public routes. Title/description come from the root
 * layout (client routes cannot export metadata); SEO surface (OG, canonical,
 * robots, sitemap) is B3-5 scope.
 */
export default function LandingPage() {
  return (
    <PublicPage>
      <LandingView />
    </PublicPage>
  );
}
