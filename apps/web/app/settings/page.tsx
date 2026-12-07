'use client';

import * as React from 'react';
import Link from 'next/link';
import { AppShell, PageHeader } from '@/components/app-shell';
import { RequireAuth, useAuth } from '@/components/auth-context';
import { EmailVerificationControl } from '@/components/account-recovery';
import { api, ApiError } from '@/lib/api';
import { PASSWORD_POLICY_HINT, newPasswordProblems } from '@/lib/account-recovery';
import { Alert, Badge, Button, Card, CardHeader, Field, Input, Spinner, buttonClass } from '@/components/ui';
import { formatDateTime } from '@/lib/formats';
import type {
  SessionDto,
  BillingPortalSummaryDto,
  BillingStateDto,
  BillingVerifiedPaymentRecordsDto,
} from '@veltrixeye/contracts';
import { SubscriptionPanel, PlanComparison } from '@/components/subscription-panel';
import { BillingCheckoutPanel } from '@/components/billing-checkout';
import { BillingCancelPanel } from '@/components/billing-cancel';
import { BillingPortalPanel } from '@/components/billing-portal';
import { BillingPaymentRecordsPanel } from '@/components/billing-payment-records';
import { WatchlistPanel } from '@/components/watchlist';
import { NotificationPreferencesPanel } from '@/components/notification-preferences';
import { NotificationCenterPanel } from '@/components/notification-center';
import { DataRequestsPanel } from '@/components/data-requests-panel';
import { commercialPlanName } from '@/lib/pricing-content';

/**
 * The sections of this page, in document order. Each has an anchor so the
 * in-page navigation (and the help centre's "Settings → Subscription" style
 * references) land on a real heading.
 */
const SECTIONS = [
  { id: 'profile', label: 'Profile & security' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'subscription', label: 'Subscription & billing' },
  { id: 'privacy', label: 'Your data & privacy' },
  { id: 'watchlist', label: 'Watchlist' },
] as const;

function Section({ id, title, description, children }: { id: string; title: string; description?: string; children: React.ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="scroll-mt-20 space-y-6">
      <div>
        <h2 id={`${id}-title`} className="text-base font-semibold text-ink-50">
          {title}
        </h2>
        {description ? <p className="mt-0.5 text-sm text-ink-300">{description}</p> : null}
      </div>
      {children}
    </section>
  );
}

/** A "Learn more" line pointing at the matching help-centre guide. */
function HelpLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Link href={href} className="text-xs text-signal-400 hover:underline">
      {children}
    </Link>
  );
}

function SettingsContent() {
  const { user, refresh } = useAuth();
  /** `null` while the session list is being read; a failed read sets `sessionsError`. */
  const [sessions, setSessions] = React.useState<SessionDto[] | null>(null);
  const [sessionsError, setSessionsError] = React.useState<string | null>(null);
  const [revokeError, setRevokeError] = React.useState<string | null>(null);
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
  const [confirm, setConfirm] = React.useState('');
  const [pwdMsg, setPwdMsg] = React.useState<{ tone: 'success' | 'danger'; text: string } | null>(null);
  const [busy, setBusy] = React.useState(false);

  const loadSessions = React.useCallback(() => {
    setSessionsError(null);
    api
      .me()
      .then(({ sessions: s }) => setSessions(s))
      .catch((err: unknown) => {
        // A failed read is not "no sessions": say so and offer a retry.
        setSessions(null);
        setSessionsError(err instanceof ApiError ? err.message : 'Your sessions could not be loaded.');
      });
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

  if (!user) return <Spinner label="Loading your account" />;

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
    // Same policy and confirmation check as the reset-password form, so the
    // message is identical everywhere and nothing weak is ever sent.
    const problems = newPasswordProblems(next, confirm);
    if (problems.password || problems.confirm) {
      setPwdMsg({ tone: 'danger', text: problems.password ?? problems.confirm ?? 'Check the new password.' });
      return;
    }
    setBusy(true);
    setPwdMsg(null);
    try {
      await api.changePassword({ currentPassword: cur, newPassword: next });
      setCur('');
      setNext('');
      setConfirm('');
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

  const revokeSession = async (id: string) => {
    setRevokeError(null);
    try {
      await api.deleteSession(id);
      loadSessions();
    } catch (err) {
      setRevokeError(err instanceof ApiError ? err.message : 'That session could not be revoked. Try again.');
    }
  };

  return (
    <AppShell>
      <PageHeader
        title="Settings"
        subtitle="Your profile, security, notifications, plan and billing."
        actions={
          <Link href="/help" className={buttonClass('ghost')}>
            Help centre
          </Link>
        }
      />

      <nav aria-label="Settings sections" className="mb-6 flex flex-wrap gap-2">
        {SECTIONS.map((section) => (
          <a
            key={section.id}
            href={`#${section.id}`}
            className="rounded-md border border-ink-700 bg-ink-800 px-3 py-1.5 text-xs font-medium text-ink-200 transition-colors hover:bg-ink-750 hover:text-ink-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal-500"
          >
            {section.label}
          </a>
        ))}
      </nav>

      <div className="grid gap-6 lg:grid-cols-3">
        {/* Main column */}
        <div className="space-y-10 lg:col-span-2">
          <Section id="profile" title="Profile & security" description="Who you are, how you sign in, and where you are signed in.">
            <div className="grid gap-6 sm:grid-cols-2">
              <Card>
                <CardHeader title="Profile" subtitle="Your account details" />
                <div className="space-y-4 px-5 py-4">
                  {profileMsg && <Alert tone={profileMsg.tone}>{profileMsg.text}</Alert>}
                  <div>
                    <Field label="Email" hint="Read-only. To change it, contact support — the new address is verified before it is trusted">
                      <Input value={user.email} disabled readOnly className="opacity-70" />
                    </Field>
                    <HelpLink href="/help/change-account-email">How to change your e-mail address</HelpLink>
                  </div>
                  <div className="rounded-md border border-ink-700 bg-ink-900 px-4 py-3">
                    <EmailVerificationControl verified={user.emailVerified} />
                  </div>
                  <Field label="Display Name" hint="Optional. Shown in the sidebar; never used in e-mails">
                    <Input
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      minLength={1}
                      maxLength={80}
                      autoComplete="name"
                      placeholder="Your name"
                    />
                  </Field>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={user.plan === 'free' ? 'neutral' : 'success'}>{commercialPlanName(user.plan)} plan</Badge>
                      <span className="text-xs text-ink-300">Account ID {user.id.slice(0, 8)}…</span>
                    </div>
                    <Button onClick={() => void saveProfile()} disabled={busy || name.trim().length < 1}>
                      Save profile
                    </Button>
                  </div>
                </div>
              </Card>

              <Card>
                <CardHeader title="Change Password" subtitle="Signs out your other devices" />
                <div className="space-y-4 px-5 py-4">
                  {pwdMsg && <Alert tone={pwdMsg.tone}>{pwdMsg.text}</Alert>}
                  <Field label="Current Password">
                    <Input
                      type="password"
                      value={cur}
                      onChange={(e) => setCur(e.target.value)}
                      autoComplete="current-password"
                      placeholder="Current password"
                    />
                  </Field>
                  <Field label="New Password" hint={PASSWORD_POLICY_HINT}>
                    <Input
                      type="password"
                      value={next}
                      onChange={(e) => setNext(e.target.value)}
                      autoComplete="new-password"
                      minLength={8}
                      maxLength={128}
                      placeholder="New password"
                    />
                  </Field>
                  <Field label="Confirm New Password">
                    <Input
                      type="password"
                      value={confirm}
                      onChange={(e) => setConfirm(e.target.value)}
                      autoComplete="new-password"
                      placeholder="Repeat the new password"
                    />
                  </Field>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <HelpLink href="/help/change-your-password">About changing your password</HelpLink>
                    <Button onClick={() => void changePassword()} disabled={busy || !cur || next.length < 8 || !confirm}>
                      Change password
                    </Button>
                  </div>
                </div>
              </Card>
            </div>

            <Card>
              <CardHeader
                title="Active Sessions"
                subtitle="Where you are signed in — revoke to sign out elsewhere"
                actions={
                  <HelpLink href="/help/sign-in-and-sessions">About sessions</HelpLink>
                }
              />
              {revokeError ? (
                <div className="px-5 pt-4">
                  <Alert tone="danger">{revokeError}</Alert>
                </div>
              ) : null}
              <div className="divide-y divide-ink-750">
                {sessionsError ? (
                  <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-6 text-sm text-ink-200">
                    <span>Your sessions could not be loaded. This does not mean there are none.</span>
                    <Button variant="secondary" onClick={loadSessions}>
                      Try again
                    </Button>
                  </div>
                ) : sessions === null ? (
                  <div className="px-5 py-6">
                    <Spinner label="Loading sessions" />
                  </div>
                ) : sessions.length === 0 ? (
                  <p className="px-5 py-6 text-sm text-ink-300">No active sessions.</p>
                ) : (
                  sessions.map((s) => (
                    <div key={s.id} className="flex flex-col gap-2 px-5 py-3 sm:flex-row sm:items-center">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2 text-sm text-ink-100">
                          {s.userAgent ? <span className="min-w-0 break-words">{s.userAgent}</span> : <span className="text-ink-300">Unknown device</span>}
                          {s.current && <Badge tone="success">this device</Badge>}
                        </div>
                        <div className="mt-0.5 text-xs text-ink-300">
                          {s.ip ?? 'unknown ip'} · since {formatDateTime(s.createdAt)} · expires {formatDateTime(s.expiresAt)}
                        </div>
                      </div>
                      {!s.current && (
                        <Button variant="ghost" className="shrink-0" onClick={() => void revokeSession(s.id)}>
                          Revoke
                        </Button>
                      )}
                    </div>
                  ))
                )}
              </div>
            </Card>
          </Section>

          <Section id="notifications" title="Notifications" description="Your inbox, which channels reach you, and how strategy alerts are delivered.">
            <NotificationCenterPanel />
            <NotificationPreferencesPanel />
          </Section>

          {/* Subscription & billing — display-only cards; the actions are the checkout and (non-immediate) cancellation. */}
          <Section id="subscription" title="Subscription & billing" description="Your plan and limits, the billing overview, checkout, payment records and the plan comparison.">
            <SubscriptionPanel
              billing={billing}
              evidenceRecorded={evidenceRecorded}
              unavailable={billingUnavailable}
            />

            {/*
              Billing Portal v1 — the read-only billing overview: the six states
              (free / awaiting verification / evidence awaiting activation /
              activated / unknown / unavailable), the server-derived plan and
              interval, the trusted persisted period end and the authoritative
              cancellation state. Display only — no invoice, payment-method
              or plan-editing action is available here (cancellation is
              the separate card below).
            */}
            <BillingPortalPanel portal={portal} unavailable={portalUnavailable} />
            {/*
              Batch B — the one self-service billing action: scheduling a
              non-immediate cancellation (stops future renewals; paid access
              runs to the derived paid-through end). Hidden entirely when the
              server states no cancellation posture.
            */}
            <BillingCancelPanel portal={portal} onCancelled={reloadBillingSurfaces} />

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

            {/* Billing Step 9b-R1 — bounded evidence records; no provider action or authority. */}
            <BillingPaymentRecordsPanel records={paymentRecords} unavailable={paymentRecordsUnavailable} />

            <PlanComparison currentPlan={billing?.subscription.plan ?? user.plan} mode={billing?.mode ?? null} />
          </Section>

          {/* Batch A: the legal documents on record and export/deletion requests (records only). */}
          <Section id="privacy" title="Your data & privacy" description="The legal documents you accepted, and how to ask for a copy of your data or for deletion.">
            <DataRequestsPanel />
          </Section>
        </div>

        {/* Side column */}
        <div className="space-y-6">
          <section id="watchlist" aria-labelledby="watchlist-title" className="scroll-mt-20 space-y-3">
            <div>
              <h2 id="watchlist-title" className="text-base font-semibold text-ink-50">
                Watchlist
              </h2>
              <p className="mt-0.5 text-sm text-ink-300">
                Kept in this browser.{' '}
                <HelpLink href="/help/markets-and-watchlist">How the watchlist works</HelpLink>
              </p>
            </div>
            <WatchlistPanel />
          </section>

          <Card>
            <CardHeader title="Help & support" subtitle="Guides for everything on this page" />
            <ul className="divide-y divide-ink-750 text-sm">
              {[
                { href: '/help/plans-and-limits', label: 'Plans, limits and what the server enforces' },
                { href: '/help/subscribe-and-pay', label: 'Subscribe: checkout, payment and activation' },
                { href: '/help/billing-problems', label: 'Billing problems' },
                { href: '/help/notification-preferences', label: 'Notification preferences and the inbox' },
                { href: '/help/sign-in-and-sessions', label: 'Sign in, sign out and active sessions' },
                { href: '/pricing', label: 'Plans and pricing' },
              ].map((link) => (
                <li key={link.href}>
                  <Link href={link.href} className="flex items-center justify-between gap-3 px-5 py-3 text-ink-200 hover:bg-ink-750 hover:text-ink-50">
                    <span>{link.label}</span>
                    <span aria-hidden="true" className="text-ink-300">
                      →
                    </span>
                  </Link>
                </li>
              ))}
              <li>
                <Link href="/support" className="flex items-center justify-between gap-3 px-5 py-3 text-ink-200 hover:bg-ink-750 hover:text-ink-50">
                  <span>Contact support</span>
                  <span aria-hidden="true" className="text-ink-300">
                    →
                  </span>
                </Link>
              </li>
            </ul>
          </Card>

          <Card>
            <CardHeader title="Safety on every plan" subtitle="What no plan includes" />
            <div className="space-y-3 px-5 py-4 text-sm text-ink-200">
              <p>
                VeltrixEye analyses the market and alerts you; it never places orders. Automated trading, live execution and broker
                execution are unavailable on every plan, and paper trading runs under server-enforced risk ceilings.
              </p>
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                <HelpLink href="/help/paper-trading-and-risk-controls">Paper trading and the safety controls</HelpLink>
                <HelpLink href="/legal/risk">Risk disclosure</HelpLink>
              </div>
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
