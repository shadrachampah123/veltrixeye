'use client';

import * as React from 'react';
import { AppShell, PageHeader } from '@/components/app-shell';
import { RequireAuth, useAuth } from '@/components/auth-context';
import { EmailVerificationControl } from '@/components/account-recovery';
import { api, ApiError } from '@/lib/api';
import { Alert, Badge, Button, Card, CardHeader, Field, Input, Spinner } from '@/components/ui';
import { formatDateTime } from '@/lib/formats';
import type {
  SessionDto,
  BillingPortalSummaryDto,
  BillingStateDto,
  BillingVerifiedPaymentRecordsDto,
} from '@veltrixeye/contracts';
import { SubscriptionPanel, PlanComparison } from '@/components/subscription-panel';
import { BillingCheckoutPanel } from '@/components/billing-checkout';
import { BillingPortalPanel } from '@/components/billing-portal';
import { BillingPaymentRecordsPanel } from '@/components/billing-payment-records';
import { WatchlistPanel } from '@/components/watchlist';
import { NotificationPreferencesPanel } from '@/components/notification-preferences';
import { NotificationCenterPanel } from '@/components/notification-center';
import { BRAND } from '@/lib/brand';

function SettingsContent() {
  const { user, refresh } = useAuth();
  const [sessions, setSessions] = React.useState<SessionDto[] | null>(null);
  const [billing, setBilling] = React.useState<BillingStateDto | null>(null);
  /**
   * Billing Step 9 — `null` billing means "loading" only while this is false.
   * A failed read is an UNAVAILABLE billing surface, never a free one: neither
   * panel may conclude from a failed request that nothing is owed.
   */
  const [billingUnavailable, setBillingUnavailable] = React.useState(false);
  /**
   * Verified payment evidence recorded during THIS UI session (the answer to an
   * explicit "Verify payment" click). Lifted here so the subscription panel and
   * the checkout surface state the same thing; it is never an authority — the
   * server still derives `paymentConfirmed` from the activation fact.
   */
  const [evidenceRecorded, setEvidenceRecorded] = React.useState(false);
  /**
   * Billing Portal v1 — the read-only overview (`GET /api/billing/portal`).
   * It is its OWN read, so a failure here cannot be mistaken for a free state:
   * `portalUnavailable` presents the overview as unavailable and claims nothing.
   */
  const [portal, setPortal] = React.useState<BillingPortalSummaryDto | null>(null);
  const [portalUnavailable, setPortalUnavailable] = React.useState(false);
  /** Billing Step 9b-R1 — the separate, bounded verified-payment read. */
  const [paymentRecords, setPaymentRecords] = React.useState<BillingVerifiedPaymentRecordsDto | null>(null);
  const [paymentRecordsUnavailable, setPaymentRecordsUnavailable] = React.useState(false);
  const [name, setName] = React.useState(user?.name ?? '');
  const [profileMsg, setProfileMsg] = React.useState<{ tone: 'success' | 'danger'; text: string } | null>(null);
  const [cur, setCur] = React.useState('');
  const [next, setNext] = React.useState('');
  const [pwdMsg, setPwdMsg] = React.useState<{ tone: 'success' | 'danger'; text: string } | null>(null);
  const [busy, setBusy] = React.useState(false);

  const loadSessions = React.useCallback(() => {
    api
      .me()
      .then(({ sessions: s }) => setSessions(s))
      .catch(() => setSessions([]));
  }, []);

  const loadBilling = React.useCallback(() => {
    api
      .getBillingState()
      .then((b) => {
        setBilling(b);
        setBillingUnavailable(false);
      })
      .catch(() => {
        setBilling(null);
        setBillingUnavailable(true);
      });
  }, []);

  const loadPortal = React.useCallback(() => {
    api
      .getBillingPortalSummary()
      .then((summary) => {
        setPortal(summary);
        setPortalUnavailable(false);
      })
      .catch(() => {
        setPortal(null);
        setPortalUnavailable(true);
      });
  }, []);

  const loadPaymentRecords = React.useCallback(() => {
    api
      .getBillingVerifiedPaymentRecords()
      .then((summary) => {
        setPaymentRecords(summary);
        setPaymentRecordsUnavailable(false);
      })
      .catch(() => {
        setPaymentRecords(null);
        setPaymentRecordsUnavailable(true);
      });
  }, []);

  /**
   * BOTH server-derived billing surfaces are re-read together. The checkout
   * panel asks for this after a checkout attempt: the first checkout writes the
   * subscription row and its immutable pricing lock, which moves the server
   * facts BOTH reads answer from — `GET /api/billing/me` (the checkout panel's
   * state) and `GET /api/billing/portal` (the overview moves `free` →
   * `awaiting_verification`). Re-reading only one of them would leave two
   * server-derived cards on this page contradicting each other until a manual
   * reload. These are plain reads of the session user's own state: no action,
   * no confirmation and no authority rides along.
   */
  const reloadBillingSurfaces = React.useCallback(() => {
    loadBilling();
    loadPortal();
  }, [loadBilling, loadPortal]);

  /**
   * Verified payment evidence was recorded during THIS UI session (the answer
   * to an explicit "Verify payment" click). The fact is lifted so the checkout
   * and subscription panels state the same thing, AND the portal overview is
   * re-read, because the evidence row just written moves the portal's
   * server-derived state (`awaiting_verification` →
   * `evidence_awaiting_activation`). The overview must not keep stating a
   * server state this page itself moved. Still display-only: the server keeps
   * deriving `paymentConfirmed` from the activation fact, never from this.
   */
  const handleEvidenceRecorded = React.useCallback(() => {
    setEvidenceRecorded(true);
    loadPortal();
    loadPaymentRecords();
  }, [loadPaymentRecords, loadPortal]);

  React.useEffect(() => {
    loadSessions();
    loadBilling();
    loadPortal();
    loadPaymentRecords();
  }, [loadSessions, loadBilling, loadPortal, loadPaymentRecords]);

  if (!user) return <Spinner />;

  const saveProfile = async () => {
    setBusy(true);
    setProfileMsg(null);
    try {
      const { user: u } = await api.updateProfile({ name: name.trim() });
      setName(u.name);
      await refresh();
      setProfileMsg({ tone: 'success', text: 'Profile updated.' });
    } catch (err) {
      setProfileMsg({ tone: 'danger', text: err instanceof ApiError ? err.message : 'Failed to update profile' });
    } finally {
      setBusy(false);
    }
  };

  const changePassword = async () => {
    setBusy(true);
    setPwdMsg(null);
    try {
      await api.changePassword({ currentPassword: cur, newPassword: next });
      setCur('');
      setNext('');
      setPwdMsg({ tone: 'success', text: 'Password changed. Your other sessions were signed out.' });
      loadSessions();
    } catch (err) {
      setPwdMsg({
        tone: 'danger',
        text: err instanceof ApiError ? err.message : 'Failed to change password',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <AppShell>
      <PageHeader
        title="Settings"
        subtitle={`${BRAND.name} user settings — profile, security, watchlist, subscription & entitlement foundations · ${BRAND.stage} safety preserved`}
      />

      <div className="grid gap-6 lg:grid-cols-3">
        {/* Left: Profile & Security */}
        <div className="space-y-6 lg:col-span-2">
          <div className="grid gap-6 sm:grid-cols-2">
            <Card>
              <CardHeader title="Profile" subtitle="User settings — stored server-side" />
              <div className="space-y-4 px-5 py-4">
                {profileMsg && <Alert tone={profileMsg.tone}>{profileMsg.text}</Alert>}
                <Field label="Email" hint="To change your address, contact support — the new address is verified before it is trusted">
                  <Input value={user.email} disabled className="opacity-60" />
                </Field>
                <div className="rounded-md border border-ink-700 bg-ink-900 px-4 py-3">
                  <EmailVerificationControl verified={user.emailVerified} />
                </div>
                <Field label="Display Name" hint="Shown in dashboard and session list">
                  <Input value={name} onChange={(e) => setName(e.target.value)} minLength={1} maxLength={80} placeholder="Your name" />
                </Field>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Badge tone={user.plan === 'free' ? 'neutral' : 'success'}>{user.plan} plan</Badge>
                    <span className="text-[11px] text-ink-500">ID: {user.id.slice(0, 8)}…</span>
                  </div>
                  <Button onClick={() => void saveProfile()} disabled={busy || name.trim().length < 1}>Save profile</Button>
                </div>
              </div>
            </Card>

            <Card>
              <CardHeader title="Change Password" subtitle="Secure credential rotation — signs out other sessions" />
              <div className="space-y-4 px-5 py-4">
                {pwdMsg && <Alert tone={pwdMsg.tone}>{pwdMsg.text}</Alert>}
                <Field label="Current Password">
                  <Input type="password" value={cur} onChange={(e) => setCur(e.target.value)} autoComplete="current-password" placeholder="Current password" />
                </Field>
                <Field label="New Password" hint="At least 8 characters, with a letter and a number">
                  <Input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" minLength={8} placeholder="New password" />
                </Field>
                <div className="flex justify-end">
                  <Button onClick={() => void changePassword()} disabled={busy || !cur || next.length < 8}>Change password</Button>
                </div>
              </div>
            </Card>
          </div>

          {/* Notification Preferences M9.2 */}
          <NotificationCenterPanel />
          <NotificationPreferencesPanel />

          {/*
            Billing Portal v1 — the read-only billing overview: the six states
            (free / awaiting verification / evidence awaiting activation /
            activated / unknown / unavailable), the server-derived plan and
            interval, the trusted persisted period end and the authoritative
            cancellation state. Display only — no cancellation, invoice,
            payment-method or plan-editing action is available.
          */}
          <BillingPortalPanel portal={portal} unavailable={portalUnavailable} />

          {/* Billing Step 9b-R1 — bounded evidence records; no provider action or authority. */}
          <BillingPaymentRecordsPanel records={paymentRecords} unavailable={paymentRecordsUnavailable} />

          {/* Subscription & Entitlement Foundations */}
          <SubscriptionPanel
            billing={billing}
            evidenceRecorded={evidenceRecorded}
            unavailable={billingUnavailable}
          />

          {/*
            Billing Step 9 — the sandbox checkout surface: four choices
            (Pro/Elite × monthly/annual), the server-provided price and FX
            disclosure, the provider's authorization URL used verbatim, and an
            explicit "Verify payment" action. No polling, no activation, no
            execution: it is suppressed once evidence is recorded here and once
            the server confirms an activation.
          */}
          <BillingCheckoutPanel
            billing={billing}
            unavailable={billingUnavailable}
            evidenceRecorded={evidenceRecorded}
            onEvidenceRecorded={handleEvidenceRecorded}
            onBillingChange={reloadBillingSurfaces}
          />

          <PlanComparison currentPlan={billing?.subscription.plan ?? user.plan} mode={billing?.mode ?? null} />

          {/* Active sessions */}
          <Card>
            <CardHeader title="Active Sessions" subtitle="Where you are signed in — revoke to sign out elsewhere" />
            <div className="divide-y divide-ink-750">
              {sessions === null ? (
                <div className="px-5 py-6"><Spinner /></div>
              ) : sessions.length === 0 ? (
                <p className="px-5 py-6 text-sm text-ink-400">No active sessions.</p>
              ) : (
                sessions.map((s) => (
                  <div key={s.id} className="flex flex-col gap-2 px-5 py-3 sm:flex-row sm:items-center">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 text-sm text-ink-100">
                        {s.userAgent ? <span className="truncate">{s.userAgent}</span> : <span className="text-ink-400">Unknown device</span>}
                        {s.current && <Badge tone="success">this device</Badge>}
                      </div>
                      <div className="mt-0.5 text-xs text-ink-400">{s.ip ?? 'unknown ip'} · since {formatDateTime(s.createdAt)} · expires {formatDateTime(s.expiresAt)}</div>
                    </div>
                    {!s.current && (
                      <Button variant="ghost" onClick={() => api.deleteSession(s.id).then(() => loadSessions()).catch(() => {})}>Revoke</Button>
                    )}
                  </div>
                ))
              )}
            </div>
          </Card>
        </div>

        {/* Right: Watchlist, Branding, Safety */}
        <div className="space-y-6">
          <WatchlistPanel />

          <Card>
            <CardHeader title="VeltrixEye Branding" subtitle="Centralized brand — single source of truth" />
            <div className="p-5 space-y-4">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-signal-600 font-mono text-sm font-bold text-white">{BRAND.short}</div>
                <div>
                  <div className="text-sm font-semibold text-ink-50">{BRAND.name}</div>
                  <div className="text-xs text-ink-400">{BRAND.tagline}</div>
                  <div className="text-[11px] text-ink-500">{BRAND.stage} · {BRAND.description}</div>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2 text-[11px]">
                <div className="rounded bg-ink-850 px-2 py-1.5 text-ink-400">Name: {BRAND.name}</div>
                <div className="rounded bg-ink-850 px-2 py-1.5 text-ink-400">Short: {BRAND.short}</div>
                <div className="rounded bg-ink-850 px-2 py-1.5 text-ink-400">Version: {BRAND.version}</div>
                <div className="rounded bg-ink-850 px-2 py-1.5 text-ink-400">Stage: {BRAND.stage}</div>
              </div>
              <div className="rounded-md border border-ink-700 bg-ink-850/50 p-2.5 text-[11px] text-ink-400">
                Branding is centralized in <span className="font-mono text-ink-200">lib/brand.ts</span> — all UI surfaces read from there. No hard-coded names elsewhere.
              </div>
            </div>
          </Card>

          <Card>
            <CardHeader title="M8.7 Safety Status" subtitle="Execution-safety controls preserved" />
            <div className="space-y-3 p-4 text-xs">
              <div className="flex items-center justify-between rounded bg-ink-850 px-3 py-2"><span className="text-ink-300">Automation</span><Badge tone="neutral">OFF default</Badge></div>
              <div className="flex items-center justify-between rounded bg-ink-850 px-3 py-2"><span className="text-ink-300">Live trading</span><Badge tone="neutral">No path</Badge></div>
              <div className="flex items-center justify-between rounded bg-ink-850 px-3 py-2"><span className="text-ink-300">Paper sim</span><Badge tone="success">Available</Badge></div>
              <div className="flex items-center justify-between rounded bg-ink-850 px-3 py-2"><span className="text-ink-300">Drawdown</span><Badge tone="success">Active 2%/3%·4%/6%·8%/10%</Badge></div>
              <div className="flex items-center justify-between rounded bg-ink-850 px-3 py-2"><span className="text-ink-300">Kill-switch</span><Badge tone="success">Enforced</Badge></div>
              <div className="flex items-center justify-between rounded bg-ink-850 px-3 py-2"><span className="text-ink-300">Risk ceilings</span><Badge tone="success">Server-side</Badge></div>
              <p className="text-[11px] leading-relaxed text-ink-500">All M8.7 controls intact: daily 2%/3% weekly 4%/6% max 8%/10% ceilings 10/15/25, codes DAILY/WEEKLY/MAX_DRAWDOWN_LIMIT + EQUITY_DATA_UNAVAILABLE trip M8.6 circuit breaker, automation OFF, no live execution path.</p>
            </div>
          </Card>

          <Card>
            <CardHeader title="Responsive Layout" subtitle="Desktop & mobile — Phase 3" />
            <div className="p-4 text-xs leading-relaxed text-ink-400">
              <ul className="space-y-1">
                <li>• Sidebar: fixed on desktop (w-60), drawer on mobile with overlay</li>
                <li>• Header: sticky mobile header with hamburger</li>
                <li>• Main: max-w-7xl centered, px-4 sm:px-6 lg:px-8</li>
                <li>• Cards: grid responsive sm:grid-cols-2 lg:grid-cols-3</li>
                <li>• Tables: overflow-x-auto with min-width for scroll</li>
                <li>• No localhost calls — relative /api proxy via next.config.mjs</li>
              </ul>
            </div>
          </Card>
        </div>
      </div>
    </AppShell>
  );
}

export default function SettingsPage() {
  return (
    <RequireAuth>
      <SettingsContent />
    </RequireAuth>
  );
}
