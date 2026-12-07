'use client';

import * as React from 'react';

import './globals.css';
import { ErrorScreen } from '@/components/error-screen';

/**
 * Stage B (B3-4 audit P1-7) — last-resort boundary. Used only when the root
 * layout itself fails, so it replaces it and must render `<html>`/`<body>` and
 * re-import the stylesheet itself. Same dependency-light screen as
 * `app/error.tsx`; no error details are ever shown.
 */
export default function GlobalErrorBoundary({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en">
      <body>
        <ErrorScreen reference={error.digest} onRetry={reset} onReload={() => window.location.reload()} />
      </body>
    </html>
  );
}
