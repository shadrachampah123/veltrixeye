'use client';

import * as React from 'react';
import { api, ApiError } from '@/lib/api';
import { Alert, Badge, Button, Card, CardHeader, Field, Input, Spinner } from '@/components/ui';
import { formatDateTime } from '@/lib/formats';
import type {
  UserNotificationItem,
  UserNotificationListResponse,
  UserNotificationSettings,
  WhatsappStatus,
} from '@veltrixeye/contracts';

/**
 * Notification centre (migration 0041): history, read state, channel and
 * category switches, WhatsApp phone verification and consent.
 *
 * The server is the authority for everything shown here: this panel only
 * renders what `/api/notifications/settings` and `/api/notifications` return.
 * Essential categories (account, security) are displayed as locked because the
 * API rejects any attempt to change them; the UI never offers the control.
 * Phone numbers are only ever shown masked — the API never returns the full
 * number, and the verification code is only ever typed by the user.
 */

type Msg = { tone: 'success' | 'danger' | 'info'; text: string } | null;

function Toggle({
  checked,
  disabled,
  onChange,
  label,
  hint,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
  label: string;
  hint?: string;
}) {
  return (
    <label className={`flex items-start gap-3 py-2 ${disabled ? 'opacity-70' : ''}`}>
      <input
        type="checkbox"
        className="mt-1"
        checked={checked}
        disabled={disabled}
        aria-label={label}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="flex flex-col">
        <span className="text-sm font-medium">{label}</span>
        {hint ? <span className="text-xs text-ink-300">{hint}</span> : null}
      </span>
    </label>
  );
}

export function NotificationCenterPanel() {
  const [settings, setSettings] = React.useState<UserNotificationSettings | null>(null);
  const [list, setList] = React.useState<UserNotificationListResponse | null>(null);
  const [unreadOnly, setUnreadOnly] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [msg, setMsg] = React.useState<Msg>(null);

  const [phone, setPhone] = React.useState('');
  const [code, setCode] = React.useState('');

  const fail = (err: unknown, fallback: string) => {
    const text = err instanceof ApiError ? err.message : fallback;
    setMsg({ tone: 'danger', text });
  };

  const loadList = React.useCallback(async (unread: boolean, before?: string) => {
    const next = await api.listNotifications({ unread, limit: 25, before });
    setList((prev) =>
      before && prev
        ? { ...next, notifications: [...prev.notifications, ...next.notifications] }
        : next,
    );
  }, []);

  const loadSettings = React.useCallback(async () => {
    const next = await api.getNotificationSettings();
    setSettings(next);
    return next;
  }, []);

  const refresh = React.useCallback(async () => {
    setLoading(true);
    setMsg(null);
    try {
      await Promise.all([loadSettings(), loadList(unreadOnly)]);
    } catch (err) {
      fail(err, 'Could not load notifications.');
    } finally {
      setLoading(false);
    }
  }, [loadList, loadSettings, unreadOnly]);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  const patchSettings = async (patch: Parameters<typeof api.updateNotificationSettings>[0]) => {
    setBusy('settings');
    setMsg(null);
    try {
      setSettings(await api.updateNotificationSettings(patch));
      setMsg({ tone: 'success', text: 'Notification settings saved.' });
    } catch (err) {
      fail(err, 'Could not save notification settings.');
    } finally {
      setBusy(null);
    }
  };

  const run = async (key: string, action: () => Promise<unknown>, success: string) => {
    setBusy(key);
    setMsg(null);
    try {
      await action();
      setMsg({ tone: 'success', text: success });
      await loadSettings();
    } catch (err) {
      fail(err, 'Request failed.');
    } finally {
      setBusy(null);
    }
  };

  const whatsapp: WhatsappStatus | null = settings?.whatsapp ?? null;
  const channelHint = (name: 'email' | 'whatsapp') =>
    settings && !settings[`${name}Available`] ? `Not available on this deployment yet (${name} provider not configured).` : undefined;

  return (
    <div className="space-y-6">
      {msg ? (
        <Alert tone={msg.tone === 'info' ? 'info' : msg.tone} role="status">
          {msg.text}
        </Alert>
      ) : null}

      <Card>
        <CardHeader
          title="Notification history"
          subtitle="Everything VeltrixEye has notified you about — newest first"
          actions={
            <div className="flex items-center gap-2">
              <label className="flex items-center gap-1 text-xs">
                <input type="checkbox" checked={unreadOnly} onChange={(e) => setUnreadOnly(e.target.checked)} aria-label="Show unread only" />
                Unread only
              </label>
              <Button
                variant="secondary"
                disabled={busy !== null || (list?.unreadCount ?? 0) === 0}
                onClick={() => run('read-all', () => api.markAllNotificationsRead().then(() => loadList(unreadOnly)), 'All notifications marked as read.')}
              >
                Mark all read {list && list.unreadCount > 0 ? `(${list.unreadCount})` : ''}
              </Button>
            </div>
          }
        />
        {loading ? (
          <Spinner label="Loading notifications" />
        ) : !list || list.notifications.length === 0 ? (
          <p className="text-sm text-ink-300">No notifications yet.</p>
        ) : (
          <ul className="divide-y">
            {list.notifications.map((item: UserNotificationItem) => (
              <li key={item.id} className={`flex items-start gap-3 py-3 ${item.readAt ? '' : 'font-medium'}`}>
                <span aria-hidden className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${item.readAt ? 'bg-transparent' : 'bg-sky-500'}`} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm">{item.title}</span>
                    <Badge tone={item.severity === 'critical' ? 'danger' : item.severity === 'warning' ? 'warning' : 'neutral'}>{item.severity}</Badge>
                    <Badge tone="neutral">{item.category}</Badge>
                    <span className="text-xs text-ink-300">{formatDateTime(item.createdAt)}</span>
                  </div>
                  <p className="mt-1 whitespace-pre-line text-sm text-ink-200">{item.body}</p>
                  {item.deliveries.length > 0 ? (
                    <p className="mt-1 text-xs text-ink-300">
                      {item.deliveries.map((d) => `${d.channel}: ${d.status}${d.failureCategory !== 'none' ? ` (${d.failureCategory})` : ''}`).join(' · ')}
                    </p>
                  ) : null}
                  {item.data?.link ? (
                    <a className="mt-1 inline-block text-xs underline" href={item.data.link}>
                      Open
                    </a>
                  ) : null}
                </div>
                {!item.readAt ? (
                  <Button
                    variant="ghost"
                    disabled={busy !== null}
                    aria-label="Mark as read"
                    onClick={() => run(`read-${item.id}`, () => api.markNotificationRead(item.id).then(() => loadList(unreadOnly)), 'Marked as read.')}
                  >
                    Mark read
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {list?.nextBefore ? (
          <div className="mt-3">
            <Button variant="secondary" disabled={busy !== null} onClick={() => run('more', () => loadList(unreadOnly, list.nextBefore ?? undefined), '')}>
              Load older
            </Button>
          </div>
        ) : null}
      </Card>

      <Card>
        <CardHeader title="Notification channels" subtitle="How VeltrixEye may reach you" />
        {settings ? (
          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <Toggle
                label="In-app notifications"
                hint="Unread items in your history. Switching off records new items as already read."
                checked={settings.channels.inApp}
                disabled={busy !== null}
                onChange={(next) => patchSettings({ channels: { inApp: next } })}
              />
              <Toggle
                label="Email notifications"
                hint={channelHint('email') ?? `Sent to your account address. Security and account emails are always on.`}
                checked={settings.channels.email}
                disabled={busy !== null || !settings.emailAvailable}
                onChange={(next) => patchSettings({ channels: { email: next } })}
              />
            </div>
            <div>
              <Toggle
                label="WhatsApp notifications"
                hint={
                  !settings.whatsappAvailable
                    ? channelHint('whatsapp')
                    : !settings.whatsapp.verified
                      ? 'Verify your phone number below first.'
                      : !settings.whatsapp.optedIn
                        ? 'Opt in to WhatsApp below first.'
                        : 'Sent to your verified number. Opt out any time below.'
                }
                checked={settings.channels.whatsapp}
                disabled={busy !== null || !settings.whatsappAvailable || !settings.whatsapp.verified || !settings.whatsapp.optedIn}
                onChange={(next) => patchSettings({ channels: { whatsapp: next } })}
              />
            </div>
          </div>
        ) : (
          <Spinner label="Loading channels" />
        )}
      </Card>

      <Card>
        <CardHeader title="Notification categories" subtitle="Which kinds of updates you receive" />
        {settings ? (
          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <Toggle label="Account" hint="Always on — essential." checked disabled onChange={() => undefined} />
              <Toggle label="Security" hint="Always on — essential safeguards cannot be disabled." checked disabled onChange={() => undefined} />
              <Toggle
                label="Strategy"
                hint="Scan completion, strategy alerts and signal updates."
                checked={settings.categories.strategy}
                disabled={busy !== null}
                onChange={(next) => patchSettings({ categories: { strategy: next } })}
              />
            </div>
            <div>
              <Toggle
                label="Billing & subscription"
                hint="Activation, receipts and expiry reminders."
                checked={settings.categories.billing}
                disabled={busy !== null}
                onChange={(next) => patchSettings({ categories: { billing: next } })}
              />
              <Toggle
                label="Platform announcements"
                hint="Announcements, maintenance and service interruptions."
                checked={settings.categories.platform}
                disabled={busy !== null}
                onChange={(next) => patchSettings({ categories: { platform: next } })}
              />
            </div>
          </div>
        ) : (
          <Spinner label="Loading categories" />
        )}
      </Card>

      <Card>
        <CardHeader title="WhatsApp verification & consent" subtitle="Verify your number, then opt in explicitly. Registration alone never opts you in." />
        {settings && whatsapp ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Badge tone={whatsapp.verified ? 'success' : 'neutral'}>{whatsapp.verified ? 'Verified' : 'Not verified'}</Badge>
              {whatsapp.maskedPhone ? <span className="font-mono">{whatsapp.maskedPhone}</span> : null}
              <Badge tone={whatsapp.optedIn ? 'success' : 'neutral'}>{whatsapp.optedIn ? 'WhatsApp opted in' : 'WhatsApp not opted in'}</Badge>
              <Badge tone={whatsapp.marketingOptedIn ? 'success' : 'neutral'}>{whatsapp.marketingOptedIn ? 'Marketing opted in' : 'No marketing'}</Badge>
            </div>

            {!settings.whatsappAvailable ? (
              <Alert tone="info">WhatsApp is not available on this deployment yet — the provider is not configured. You can still use in-app and email notifications.</Alert>
            ) : null}

            {!whatsapp.verified || whatsapp.verificationPending ? (
              <div className="grid gap-3 md:grid-cols-2">
                <div className="space-y-2">
                  <Field label="Phone number (Ghana: 0XX XXX XXXX or +233…)">
                    <Input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+233 24 123 4567" autoComplete="tel" inputMode="tel" />
                  </Field>
                  <Button
                    variant="secondary"
                    disabled={busy !== null || !settings.whatsappAvailable || whatsapp.resendAfterMs > 0 || phone.trim().length < 6}
                    onClick={() =>
                      run('phone', () => api.requestPhoneVerification(phone.trim()).then(() => setPhone('')), 'Verification code sent. It expires in 10 minutes.')
                    }
                  >
                    {whatsapp.resendAfterMs > 0 ? `Resend in ${Math.ceil(whatsapp.resendAfterMs / 1000)}s` : whatsapp.verificationPending ? 'Resend code' : 'Send code'}
                  </Button>
                </div>
                {whatsapp.verificationPending ? (
                  <div className="space-y-2">
                    <Field label="6-digit code">
                      <Input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" placeholder="••••••" />
                    </Field>
                    <Button disabled={busy !== null || code.length !== 6} onClick={() => run('verify', () => api.verifyPhone(code).then(() => setCode('')), 'Phone number verified. Now opt in to WhatsApp below if you want messages there.')}>
                      Verify
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {whatsapp.verified ? (
              <div className="flex flex-wrap gap-2">
                {!whatsapp.optedIn ? (
                  <Button disabled={busy !== null} onClick={() => run('optin', () => api.whatsappOptIn(), 'You are opted in to WhatsApp notifications.')}>
                    Opt in to WhatsApp
                  </Button>
                ) : (
                  <Button variant="danger" disabled={busy !== null} onClick={() => run('optout', () => api.whatsappOptOut(), 'You are opted out of WhatsApp notifications.')}>
                    Opt out of WhatsApp
                  </Button>
                )}
                {whatsapp.optedIn && !whatsapp.marketingOptedIn ? (
                  <Button variant="secondary" disabled={busy !== null} onClick={() => run('mkt-in', () => api.whatsappMarketingOptIn(), 'Marketing messages opted in.')}>
                    Opt in to marketing
                  </Button>
                ) : null}
                {whatsapp.marketingOptedIn ? (
                  <Button variant="secondary" disabled={busy !== null} onClick={() => run('mkt-out', () => api.whatsappMarketingOptOut(), 'Marketing messages opted out.')}>
                    Opt out of marketing
                  </Button>
                ) : null}
                <Button variant="ghost" disabled={busy !== null} onClick={() => run('rm-phone', () => api.removePhone(), 'Phone number removed.')}>
                  Remove number
                </Button>
              </div>
            ) : null}
          </div>
        ) : (
          <Spinner label="Loading WhatsApp status" />
        )}
      </Card>
    </div>
  );
}
