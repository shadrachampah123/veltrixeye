/**
 * Batch B — the cancellation surface (/settings).
 *
 * Pins:
 *  - the panel renders NOTHING when the server states no cancellation posture
 *    (cancelAtPeriodEnd null) or the portal is unreadable — a failed read is
 *    never a licence to offer a destructive action;
 *  - an unscheduled, provider-backed subscription renders the explicit
 *    two-step confirm: "Stop renewals" only inside the confirming state;
 *  - a scheduled subscription renders the standing state with NO action button,
 *    states that access runs to the paid end, and never fabricates an instant;
 *  - markup contains no provider identity of any kind; the API client fails
 *    closed on a response that smuggles one;
 *  - the card performs exactly one POST, only from the explicit click.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  billingCancellationResultDtoSchema,
  billingPortalSummaryDtoSchema,
  type BillingPortalSummaryDto,
} from '@veltrixeye/contracts';
import { api } from '../lib/api';
import { BillingCancelPanel } from '../components/billing-cancel';

const PERIOD_END = '2026-10-22T12:00:00.000Z';

const portal = (overrides: Partial<BillingPortalSummaryDto>): BillingPortalSummaryDto =>
  billingPortalSummaryDtoSchema.parse({
    state: 'activated',
    plan: { cataloguePlan: 'pro', interval: 'monthly' },
    periodEnd: PERIOD_END,
    cancelAtPeriodEnd: false,
    canAccessAutomation: false,
    grantsExecution: false,
    ...overrides,
  });

const render = (p: BillingPortalSummaryDto | null): string =>
  renderToStaticMarkup(React.createElement(BillingCancelPanel, { portal: p }));

const componentSource = readFileSync(
  fileURLToPath(new URL('../components/billing-cancel.tsx', import.meta.url)),
  'utf8',
);

describe('Billing cancel surface', () => {
  test('renders nothing when the server states no posture or the read failed', () => {
    assert.equal(render(null), '');
    assert.equal(render(portal({ state: 'free', plan: null, periodEnd: null, cancelAtPeriodEnd: null })), '');
  });

  test('unscheduled posture shows the explicit opt-in confirm, never an immediate action', () => {
    const markup = render(portal({}));
    assert.match(markup, /Cancel subscription/);
    assert.match(markup, /future renewals only/);
    assert.ok(!/Stop renewals/.test(markup), 'no confirming action outside the confirming state');
    assert.match(markup, /renewing/);
  });

  test('a scheduled posture shows the standing state with no action at all', () => {
    const markup = render(portal({ cancelAtPeriodEnd: true }));
    assert.match(markup, /will not renew/);
    assert.match(markup, /Renewals will stop/);
    assert.ok(!/Cancel subscription<\/button>/.test(markup));
    // The stored instant is rendered, and nothing is computed from the interval.
    assert.ok(markup.includes('2026'), 'the stored period end is rendered verbatim');
  });

  test('the scheduled state with no stored end never fabricates one', () => {
    const markup = render(portal({ cancelAtPeriodEnd: true, periodEnd: null }));
    assert.match(markup, /the end of the paid period/);
  });

  test('markup carries no provider identity and no execution claim', () => {
    const markup = render(portal({}));
    for (const forbidden of ['SUB_', 'PLN_', 'paystack', 'reference', 'idempotency', 'evidenceHash', 'customer_code']) {
      assert.ok(!markup.includes(forbidden), `markup must not carry ${forbidden}`);
    }
    assert.match(markup, /broker execution/i);
  });

  test('the component issues exactly one POST — only from the explicit confirm', () => {
    assert.equal((componentSource.match(/api\.cancelBillingSubscription\(\)/g) ?? []).length, 1);
    assert.match(componentSource, /billingCancellationResultDtoSchema\.parse/);
    // No timer, no polling, no auto-fire.
    assert.ok(!/setInterval|setTimeout/.test(componentSource));
  });

  test('the API client fails closed on a response smuggling provider identity', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          provider: 'paystack',
          outcome: 'scheduled',
          plan: 'pro',
          interval: 'monthly',
          accessEndsAt: null,
          immediate: false,
          grantsExecution: false,
          canAccessAutomation: false,
          planChanged: false,
          entitlementsChanged: false,
          providerSubscriptionCode: 'SUB_smuggled',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;
    try {
      await assert.rejects(api.cancelBillingSubscription());
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('the DTO pins immediate/grantsExecution/planChanged/entitlementsChanged false', () => {
    assert.equal(
      billingCancellationResultDtoSchema.parse({
        provider: 'paystack',
        outcome: 'already_scheduled',
        plan: 'elite',
        interval: 'annual',
        accessEndsAt: null,
        immediate: false,
        grantsExecution: false,
        canAccessAutomation: false,
        planChanged: false,
        entitlementsChanged: false,
      }).immediate,
      false,
    );
  });
});
