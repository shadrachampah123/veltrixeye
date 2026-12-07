'use client';

import * as React from 'react';

import { ErrorScreen } from '@/components/error-screen';

/**
 * Stage B (B3-4 audit P1-7) — root error boundary. Catches render errors in
 * any route below the root layout and shows the branded recovery screen
 * (`components/error-screen.tsx`) instead of Next's default. The root layout
 * — and therefore the auth provider — stays mounted around it.
 *
 * Only `error.digest` (an opaque hash Next generates) leaves this file; the
 * error itself is never rendered. `reset()` re-renders the failed boundary.
 */
export default function RootErrorBoundary({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return <ErrorScreen reference={error.digest} onRetry={reset} onReload={() => window.location.reload()} />;
}
