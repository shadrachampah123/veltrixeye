/**
 * B3-2 — help centre content.
 *
 * Every article describes what the application does today, in the words the
 * UI uses, with links to the routes that exist. Facts come from the code and
 * from `docs/` (account-recovery, alerts, backtesting, billing, risk, scanner,
 * notifications). Nothing here promises profits or trading outcomes; the
 * pinned risk sentences from `lib/legal-copy.ts` are shown where relevant.
 *
 * Rendering: `components/help.tsx` (server components, no markdown parser —
 * the block structure below is the content model). `test/public-site.test.ts`
 * checks that every slug is unique, every link points at a known route and
 * every article renders.
 */

export type HelpSectionId =
  | 'account'
  | 'getting-around'
  | 'strategies'
  | 'scanner'
  | 'alerts'
  | 'backtests'
  | 'markets'
  | 'billing'
  | 'safety'
  | 'troubleshooting';

export interface HelpSection {
  id: HelpSectionId;
  title: string;
  summary: string;
}

export const HELP_SECTIONS: readonly HelpSection[] = [
  { id: 'account', title: 'Account & security', summary: 'Registration, sign-in, sessions, password reset, e-mail verification and notification settings.' },
  { id: 'getting-around', title: 'Getting around', summary: 'The dashboard and every page in the navigation, and what each one is for.' },
  { id: 'strategies', title: 'Strategies & timeframes', summary: 'Authoring a strategy, the three timeframe roles, publishing versions and the workbench.' },
  { id: 'scanner', title: 'Live scanner', summary: 'Running the scanner and reading its results without fooling yourself.' },
  { id: 'alerts', title: 'Setups & alerts', summary: 'What a setup contains, how alerts are generated and how they are delivered.' },
  { id: 'backtests', title: 'Backtests', summary: 'Replaying a published strategy on historical candles and reading R-based results.' },
  { id: 'markets', title: 'Markets & watchlist', summary: 'The instrument universe, candle data and your watchlist.' },
  { id: 'billing', title: 'Plans & billing', summary: 'Plans, limits, checkout, activation and what to do when a payment looks stuck.' },
  { id: 'safety', title: 'Paper trading & safety', summary: 'The risk policy, platform ceilings, kill switch and why no orders are ever placed.' },
  { id: 'troubleshooting', title: 'Troubleshooting', summary: 'Common symptoms, their real causes, and how to report an issue.' },
];

export type HelpLink = { href: string; label: string };

export type HelpBlock =
  | { type: 'p'; text: string }
  | { type: 'h'; text: string }
  | { type: 'steps'; items: string[] }
  | { type: 'list'; items: string[] }
  | { type: 'note'; tone: 'info' | 'warning'; text: string }
  | { type: 'links'; items: HelpLink[] };

export interface HelpArticle {
  slug: string;
  section: HelpSectionId;
  title: string;
  /** One or two sentences; used on the index, in search and as the page description. */
  summary: string;
  /** Extra words the index search matches. */
  keywords?: string;
  blocks: HelpBlock[];
}

export const HELP_ARTICLES: readonly HelpArticle[] = [
  /* ---------------------------------------------------------------- account */
  {
    slug: 'create-an-account',
    section: 'account',
    title: 'Create an account',
    summary: 'Register with your e-mail address and a password, then confirm the address when the verification e-mail arrives.',
    keywords: 'register sign up verification e-mail',
    blocks: [
      { type: 'steps', items: [
        'Open the registration page from the landing page or the sign-in page (“Create one”).',
        'Enter your e-mail address, a password and optionally your name. The password must be 8–128 characters and contain at least one letter and one digit.',
        'Submit the form. You are signed in immediately and land on the dashboard — or back on the page you were trying to open (for example Settings after “Subscribe in Settings”) when a sign-in link remembered it.',
      ] },
      { type: 'p', text: 'After registration VeltrixEye mails you a link to verify your e-mail address. Verification is a trust signal, not an access gate: your account works fully before you verify, and nothing is locked if the e-mail is late. If the message does not arrive, check your spam folder first, then use “Resend” on the Settings page (see Verify your e-mail).' },
      { type: 'note', tone: 'info', text: 'Registration is rate limited per network address to slow down automated sign-ups. If you are refused, wait a few minutes and try again.' },
      { type: 'links', items: [
        { href: '/register', label: 'Create an account' },
        { href: '/help/verify-your-email', label: 'Verify your e-mail' },
      ] },
    ],
  },
  {
    slug: 'sign-in-and-sessions',
    section: 'account',
    title: 'Sign in, sign out and active sessions',
    summary: 'How sign-in works, where your sessions are listed, and how to sign out a device you no longer use.',
    keywords: 'login logout session revoke device',
    blocks: [
      { type: 'p', text: 'Sign in with your e-mail address and password. A session cookie keeps you signed in on that browser (30 days by default); it is HttpOnly and sent only to VeltrixEye. Signing out from the sidebar (open the menu first on a phone) ends the session on that device.' },
      { type: 'h', text: 'If your session ends while you are working' },
      { type: 'p', text: 'When a session is no longer valid — it expired, it was revoked, or the password was changed — the next request that notices it returns you to the sign-in page with a “next” hint. After signing in again you are taken back to the page you were on. Nothing is lost: strategies, setups, alerts and backtests are stored on the server.' },
      { type: 'h', text: 'Active sessions' },
      { type: 'steps', items: [
        'Open Settings → “Active Sessions” to see where you are signed in.',
        'Use “Revoke” next to a session to sign that device out immediately.',
        'Changing your password also signs out every other device.',
      ] },
      { type: 'links', items: [
        { href: '/login', label: 'Sign in' },
        { href: '/settings', label: 'Settings' },
        { href: '/help/change-your-password', label: 'Change your password' },
      ] },
    ],
  },
  {
    slug: 'reset-your-password',
    section: 'account',
    title: 'Reset a forgotten password',
    summary: 'Request a single-use reset link, then choose a new password within 30 minutes.',
    keywords: 'forgot password reset link expired',
    blocks: [
      { type: 'steps', items: [
        'On the sign-in page choose “Forgot password?”.',
        'Enter your e-mail address and submit. The screen always shows the same confirmation, whether or not the address is registered, so nobody can probe which addresses have accounts.',
        'Open the link in the e-mail within 30 minutes. The link is single-use; requesting a new one invalidates the previous one.',
        'Choose a new password (8–128 characters, at least one letter and one digit) and confirm it.',
      ] },
      { type: 'p', text: 'After a successful reset every other device is signed out, and you stay signed in on the device you used to reset.' },
      { type: 'h', text: 'If the e-mail does not arrive' },
      { type: 'list', items: [
        'Check the spam folder and confirm you entered the address you registered with.',
        'Requests are throttled (one per minute and a few per hour per account, plus a per-network limit). Wait and try again.',
        'Still nothing? Contact support from the support page — include the approximate time of your request, never your password.',
      ] },
      { type: 'links', items: [
        { href: '/forgot-password', label: 'Forgot password' },
        { href: '/support', label: 'Contact support' },
      ] },
    ],
  },
  {
    slug: 'change-your-password',
    section: 'account',
    title: 'Change your password',
    summary: 'Change the password from Settings; other devices are signed out automatically.',
    keywords: 'password change rotate',
    blocks: [
      { type: 'steps', items: [
        'Open Settings → “Change Password”.',
        'Enter the current password and the new password twice. The new password must differ from the current one and follow the same policy (8–128 characters, at least one letter and one digit).',
        'Save. All other sessions are revoked; this device stays signed in.',
      ] },
      { type: 'note', tone: 'warning', text: 'VeltrixEye never asks for your password by e-mail. If you receive such a message, do not reply — report it from the support page.' },
      { type: 'links', items: [{ href: '/settings', label: 'Settings' }] },
    ],
  },
  {
    slug: 'verify-your-email',
    section: 'account',
    title: 'Verify your e-mail address',
    summary: 'Confirm your address with the link mailed at registration, or resend it from Settings. Verification never gates access.',
    keywords: 'verification resend confirmed trusted',
    blocks: [
      { type: 'p', text: 'A verification link is mailed when you register. Open it to mark the address as verified; opening an already-used link is harmless. The link is valid for 24 hours.' },
      { type: 'h', text: 'Resend the link' },
      { type: 'steps', items: [
        'Open Settings → “Profile”. The verification control shows whether the address is verified.',
        'Choose “Resend”. A new link is mailed and the previous link stops working.',
        'There is a 60-second cooldown and a limit of five links per hour per account, plus a per-network limit — the control tells you when to try again.',
      ] },
      { type: 'p', text: 'An unverified address keeps full access to every feature. The dashboard shows a reminder banner until you verify.' },
      { type: 'links', items: [
        { href: '/settings', label: 'Settings' },
        { href: '/help/change-account-email', label: 'Change your e-mail address' },
      ] },
    ],
  },
  {
    slug: 'change-account-email',
    section: 'account',
    title: 'Change your e-mail address',
    summary: 'Changing the account e-mail is not self-service yet: ask support, and the new address is verified before it is trusted.',
    keywords: 'e-mail change address update',
    blocks: [
      { type: 'p', text: 'The e-mail field on the Settings → Profile card is read-only. To change the address on your account, contact support from the support page with the current address, the new address and a short confirmation that you control both. The operator updates the account and the new address is verified by a link mailed to it before it is treated as trusted.' },
      { type: 'note', tone: 'info', text: 'Self-service e-mail change is on the roadmap. Until then support is the only path, and no response time is promised.' },
      { type: 'links', items: [{ href: '/support', label: 'Contact support' }] },
    ],
  },
  {
    slug: 'notification-preferences',
    section: 'account',
    title: 'Notification preferences and the inbox',
    summary: 'Choose which notifications reach you by e-mail or WhatsApp, turn on browser push, and read everything in the in-app inbox.',
    keywords: 'notifications e-mail whatsapp push inbox preferences',
    blocks: [
      { type: 'p', text: 'Settings → Notifications has two parts: the inbox (history with unread markers, “mark read”, an unread-only filter and older pages) and the channel preferences.' },
      { type: 'h', text: 'Channels' },
      { type: 'list', items: [
        'In-app: every notification is stored in your inbox (the newest 500).',
        'E-mail: a copy is queued for the categories you enable when the deployment has an e-mail provider configured. The inbox shows the delivery status per channel, including “could not be delivered”.',
        'WhatsApp: only when the deployment has WhatsApp configured, you have verified your number and you have opted in. WhatsApp is not enabled in this deployment yet.',
        'Push: browser push for strategy alerts per strategy when push is configured on the deployment; the preference card says so when it is not.',
      ] },
      { type: 'p', text: 'Categories you can switch: strategy, billing and platform. Account and security messages are always on. Marketing consent is a separate switch.' },
      { type: 'note', tone: 'info', text: 'Strategy alerts are delivered by the alert outbox through the channels set on the “Alert delivery” card (webhook, browser push, quiet hours). Per-strategy routing overrides — muted, or a shorter channel list — are shown read-only on that card; there is no in-app editor for them yet, and they are separate from the category switches.' },
      { type: 'links', items: [
        { href: '/settings', label: 'Settings' },
        { href: '/help/alerts-delivery', label: 'Setups & alerts' },
      ] },
    ],
  },
  /* -------------------------------------------------------- getting around */
  {
    slug: 'dashboard-tour',
    section: 'getting-around',
    title: 'Dashboard and navigation tour',
    summary: 'What the dashboard shows and what every page in the navigation is for.',
    keywords: 'dashboard navigation pages menu overview',
    blocks: [
      { type: 'p', text: 'The dashboard is the overview: counters for strategies, active setups, scanner status and safety; the most recent setups with entry, stop, targets and reward:risk; an explanation of the HTF → Setup → Entry workflow; the scanner workspace; your strategies; your watchlist; and your plan card with current limits. If your e-mail is not verified yet, a banner offers to resend the link.' },
      { type: 'h', text: 'Pages' },
      { type: 'list', items: [
        'Dashboard — overview and health.',
        'Strategies — your strategies and their versions; create, edit drafts, publish, open a version.',
        'Workbench — the step-by-step HTF → Setup → Entry pipeline for a published version: evaluate, detect, score and transition into a setup.',
        'Setups — every detected setup with its quality score, levels and history; generate an alert from a setup.',
        'Alerts — generated alerts, filters, acknowledgement and per-strategy delivery channels; the alert detail page explains the alert.',
        'Backtests — replay history and results; start a new replay.',
        'Markets — the instrument universe, candle data and coverage per instrument; your watchlist.',
        'Live Scanner — trigger a scan and inspect runs, outcomes and stale-data rejections (Pro and Elite).',
        'Trading — risk policy, the paper simulator and the safety controls (kill switch, emergency stop).',
        'Settings — profile, e-mail verification, password, sessions, plan and billing, watchlist, notifications.',
      ] },
      { type: 'p', text: 'On narrow screens the navigation collapses behind a menu button; every page keeps the same sections in a single column.' },
      { type: 'links', items: [{ href: '/dashboard', label: 'Open the dashboard' }] },
    ],
  },
  /* ------------------------------------------------------------ strategies */
  {
    slug: 'create-and-publish-a-strategy',
    section: 'strategies',
    title: 'Create and publish a strategy',
    summary: 'Define timeframes, conditions, rule groups and the risk model, save a draft, then publish an immutable version.',
    keywords: 'strategy builder conditions rule groups risk publish version draft',
    blocks: [
      { type: 'steps', items: [
        'Open Strategies → “New strategy”. Give it a name and an optional description.',
        'Choose the three timeframe roles: higher-timeframe bias, setup and entry (see Timeframes explained).',
        'Choose the market scope: the instruments the strategy is evaluated on.',
        'Add conditions into rule groups. Each condition has a type (for example Break of structure, Order block, Engulfing candle), parameters, and a classification: required, optional, confirmation or disqualifying. Groups combine their conditions with AND or OR.',
        'Add filters if you want them: session, news, volatility or spread.',
        'Set the risk model: stop-loss method and buffer, take-profit method and targets, minimum reward:risk and the minimum quality score.',
        'Save the draft. Use “Publish” on the strategy page when the configuration is complete — publishing validates it (at least one required or confirmation group that can actually pass) and freezes it as a version.',
      ] },
      { type: 'note', tone: 'info', text: 'Published versions are immutable by design. To change a rule, create a new version from the strategy page: it starts as a copy of the current version and the old one stays frozen for traceability.' },
      { type: 'p', text: 'The free tier holds one strategy. When the limit is reached the server refuses a new strategy with the message “Strategy limit reached”; archive a strategy or upgrade in Settings → Subscription.' },
      { type: 'links', items: [
        { href: '/strategies/new', label: 'New strategy' },
        { href: '/help/timeframes-explained', label: 'Timeframes explained' },
        { href: '/pricing', label: 'Plans and limits' },
      ] },
    ],
  },
  {
    slug: 'timeframes-explained',
    section: 'strategies',
    title: 'Timeframes explained',
    summary: 'The 14 supported timeframes and the three roles every strategy assigns: higher-timeframe bias, setup and entry.',
    keywords: 'timeframe HTF bias setup entry 1m 4h 1d closed candle',
    blocks: [
      { type: 'p', text: 'VeltrixEye works with one canonical list of timeframes: 1m, 3m, 5m, 15m, 30m, 1h, 2h, 4h, 8h, 12h, 1d, 3d, 1w and 1M. Input such as “4H”, “1D” or “60m” is normalised to the canonical value.' },
      { type: 'h', text: 'The three roles' },
      { type: 'list', items: [
        'Higher-timeframe bias — the directional filter, usually a higher timeframe than the setup (for example 4h or 1d).',
        'Setup timeframe — where structure and pattern conditions are evaluated (for example 1h).',
        'Entry timeframe — where confirmation conditions and the precise entry are evaluated (for example 15m or 5m).',
      ] },
      { type: 'p', text: 'Any timeframe can play any role. Conditions can also be anchored a number of candles back on their own timeframe, which is how a sequence such as “4h sweep, then 1h break and retest, then 15m rejection” is expressed.' },
      { type: 'h', text: 'Closed candles only' },
      { type: 'p', text: 'Every evaluation — workbench, scanner and backtest — uses candles that have fully closed at the moment of evaluation. A forming candle is never read, and the scanner additionally refuses data older than a per-timeframe freshness threshold. This is what makes results deterministic and prevents look-ahead.' },
      { type: 'links', items: [{ href: '/help/create-and-publish-a-strategy', label: 'Create and publish a strategy' }] },
    ],
  },
  {
    slug: 'workbench-evaluate-detect-score',
    section: 'strategies',
    title: 'Use the workbench: evaluate, detect, score',
    summary: 'Run the pipeline by hand on a published version to see exactly what the engine concludes at each step.',
    keywords: 'workbench evaluate detect score transition version',
    blocks: [
      { type: 'p', text: 'The Workbench (and the version page) runs the same engines the scanner uses, one step at a time, for one published version, instrument, direction and point in time.' },
      { type: 'steps', items: [
        'Evaluate — shows whether the strategy conditions are met on closed candles at that time, group by group.',
        'Detect — derives the setup: direction, entry, stop-loss and targets from the candles.',
        'Score — computes the quality score and grade and checks the strategy’s minimum quality score.',
        'Transition — moves a qualifying setup into your Setups, where it can become an alert.',
      ] },
      { type: 'note', tone: 'info', text: 'The workbench needs a published version; a draft shows “Publish it first”.' },
      { type: 'links', items: [{ href: '/workbench', label: 'Open the workbench' }] },
    ],
  },
  /* --------------------------------------------------------------- scanner */
  {
    slug: 'run-the-scanner',
    section: 'scanner',
    title: 'Run the live scanner',
    summary: 'Trigger a scan, follow the run, and read what was evaluated, rejected as stale and found. Included with Pro and Elite.',
    keywords: 'scanner trigger run outcomes stale cursor',
    blocks: [
      { type: 'p', text: 'The Live Scanner page evaluates your published strategies across the instrument universe on closed candles. Live scanning is included with Pro and Elite; on the free tier the page explains the requirement.' },
      { type: 'steps', items: [
        'Open Live Scanner. The header shows the scanner status and the last run.',
        'Choose “Trigger Scan”. Only one scan runs at a time; a second trigger while a scan is running is reported as skipped, not queued twice.',
        'Follow the run card: status, instruments evaluated, detections and rejections. The last-run outcomes list shows, per instrument and timeframe, whether data was fresh and what the engine concluded.',
        'Setups found by the scanner appear on the Setups page with their quality score and levels.',
      ] },
      { type: 'h', text: 'Stale-data policy' },
      { type: 'p', text: 'Each timeframe has a freshness threshold (for example 2 hours for 1h candles, 48 hours for 1d candles). If any required timeframe is stale, missing or incomplete for an instrument, the scanner does not evaluate it and records the reason — it never produces a result from bad data. Market closures and weekends therefore show up as rejections, which is expected.' },
      { type: 'links', items: [
        { href: '/scanner', label: 'Live Scanner' },
        { href: '/help/interpret-scanner-results', label: 'Interpret scanner results' },
        { href: '/pricing', label: 'Plans' },
      ] },
    ],
  },
  {
    slug: 'interpret-scanner-results',
    section: 'scanner',
    title: 'How to interpret scanner results',
    summary: 'What a run, a setup and a quality score do and do not tell you — reading results without fooling yourself.',
    keywords: 'interpret results quality score probability profit expectancy honesty',
    blocks: [
      { type: 'p', text: 'A scanner run answers one narrow question: “on the candles that have closed so far, which instruments met the rules of my published strategies?” It is a mechanical reading of your own criteria, not a forecast.' },
      { type: 'h', text: 'Reading a run' },
      { type: 'list', items: [
        '“Nothing found” is usually correct behaviour: the conditions were not met on closed candles, the data was stale by the per-timeframe threshold, or the setup scored below your minimum quality score. The outcomes list tells you which.',
        'Rejections are data facts (stale, incomplete, missing timeframe), not errors. A weekend or a market closure produces many of them.',
        'The run ledger is append-only: compare runs over time rather than reading one run in isolation.',
      ] },
      { type: 'h', text: 'Reading a setup and its quality score' },
      { type: 'list', items: [
        'The quality score measures confluence with the criteria you defined — how many of your optional conditions held alongside the required ones. It is a measure of fit to your rules, not a probability of profit.',
        'Entry, stop-loss and targets are levels the engine derived from the candles under your risk model; reward:risk is computed from those levels. They describe the setup, not what the market will do.',
        'A setup that scored below your minimum quality score never becomes an alert; that gate is yours and you can change it in the strategy risk model.',
      ] },
      { type: 'note', tone: 'warning', text: 'Past behaviour of a ruleset — in a backtest or on paper — is not indicative of future results. VeltrixEye provides information and analysis tools only and does not provide investment advice. Trading involves substantial risk of loss.' },
      { type: 'links', items: [
        { href: '/help/run-a-backtest', label: 'Run a backtest' },
        { href: '/legal/risk', label: 'Risk disclosure' },
      ] },
    ],
  },
  /* ---------------------------------------------------------------- alerts */
  {
    slug: 'alerts-generate-acknowledge',
    section: 'alerts',
    title: 'Generate, read and acknowledge alerts',
    summary: 'Turn a qualifying setup into an alert, read what it contains, acknowledge it, and see how it was delivered.',
    keywords: 'alert generate acknowledge detail delivery status',
    blocks: [
      { type: 'steps', items: [
        'Open Setups and choose a setup (or use “Generate alert” on the Setups page).',
        'Confirm the trigger state if the form offers it. Generating the same alert again does not create a duplicate: the server replays the existing alert.',
        'Open the alert from Alerts. The detail page shows the trigger state, quality score and grade, your minimum-score gate, direction, entry, stop-loss and targets, when the setup was detected, the strategy it came from, and the delivery ledger — what the platform did with the alert, per channel.',
        'Use “Acknowledge” when you have seen it. Acknowledgement is idempotent and the first timestamp is kept.',
      ] },
      { type: 'p', text: 'An alert is a suggestion produced by your rules. It is never an order: VeltrixEye does not connect to a broker and cannot place one.' },
      { type: 'links', items: [
        { href: '/alerts', label: 'Alerts' },
        { href: '/help/alerts-delivery', label: 'Alert delivery channels' },
      ] },
    ],
  },
  {
    slug: 'alerts-delivery',
    section: 'alerts',
    title: 'Alert delivery channels',
    summary: 'E-mail, webhook and browser push per strategy — what is configured, how delivery status is shown, and why a channel may be unavailable.',
    keywords: 'e-mail webhook push channel delivery failed unavailable outbox',
    blocks: [
      { type: 'p', text: 'Alert delivery is asynchronous. Generating an alert writes a durable job; a separate delivery process sends it later, so generation itself performs no external I/O and a provider outage never blocks the request.' },
      { type: 'list', items: [
        'E-mail — delivered by the deployment’s e-mail provider (SMTP or the Resend API, whichever is configured). If none is configured the job is recorded as unavailable, never as delivered.',
        'Webhook — an HTTPS endpoint and a signing secret you register under Settings → Notifications → Alert delivery; per-strategy routing is shown there read-only. Private addresses are refused, every request is signed (x-veltrixeye-signature), retries are bounded and every attempt is recorded.',
        'Push — browser push (Web Push) per strategy, available when the deployment has push configured; the preference card says when it is not.',
      ] },
      { type: 'h', text: 'Why an alert did not arrive' },
      { type: 'list', items: [
        'The setup never became an alert (quality gate) — check the Setups page.',
        'The channel is not enabled for that strategy, or the deployment has no provider for it.',
        'The provider rejected the message (for example an invalid webhook URL); the delivery status and failure category are shown on the alert.',
        'For e-mail, check spam; the sender address is configured by the operator.',
      ] },
      { type: 'links', items: [
        { href: '/alerts', label: 'Alerts' },
        { href: '/help/notification-preferences', label: 'Notification preferences' },
      ] },
    ],
  },
  /* -------------------------------------------------------------- backtests */
  {
    slug: 'run-a-backtest',
    section: 'backtests',
    title: 'Run a backtest and read the results',
    summary: 'Replay a published version over a date range with explicit costs, and read the R-based metrics for what they are.',
    keywords: 'backtest replay win rate expectancy drawdown profit factor costs pips R',
    blocks: [
      { type: 'steps', items: [
        'Open Backtests → “New backtest”. Choose a strategy version, an instrument and direction, and a date range.',
        'Set the exit policy (stop-loss, take-profit leg, maximum hold) and, if you want them, costs in pips: fee and slippage per side and spread.',
        'Run the backtest. Identical inputs produce an identical run; a repeated request returns the stored run.',
        'Read the result: trade count, win rate, expectancy, profit factor, maximum drawdown, average win and loss — all expressed in R (multiples of the initial risk) so different instruments are comparable.',
      ] },
      { type: 'h', text: 'What a backtest is' },
      { type: 'list', items: [
        'A deterministic replay through the same evaluation, detection and scoring engines the scanner uses, on look-ahead-proof candle prefixes.',
        'Capped per run (up to 4,500 anchors and 500 stored trades) and counted against your monthly replay allowance by plan.',
      ] },
      { type: 'h', text: 'What a backtest is not' },
      { type: 'list', items: [
        'Not a prediction: it describes how the rules behaved on the held historical candles under the costs you entered.',
        'Not a broker simulation: fills are modelled at candle prices with your cost assumptions, not at a real spread or with real execution.',
        'Not a substitute for forward testing — use the paper simulator to rehearse the rules going forward.',
      ] },
      { type: 'note', tone: 'warning', text: 'Past performance is not indicative of future results. A positive backtest does not mean a strategy will be profitable.' },
      { type: 'links', items: [
        { href: '/backtests/new', label: 'New backtest' },
        { href: '/help/paper-trading-and-risk-controls', label: 'Paper trading & safety' },
      ] },
    ],
  },
  /* --------------------------------------------------------------- markets */
  {
    slug: 'markets-and-watchlist',
    section: 'markets',
    title: 'Markets, candle data and your watchlist',
    summary: 'The curated instrument universe, what the instrument page shows, and how the watchlist works.',
    keywords: 'markets instruments candles coverage watchlist provider data',
    blocks: [
      { type: 'p', text: 'Markets lists the instruments VeltrixEye holds data for: forex majors (EURUSD, GBPUSD, USDJPY), gold (XAUUSD), crypto (BTCUSD, ETHUSD), a stock (AAPL), an ETF (SPY) and an index entry (SPX500, which is listed but excluded from data ingestion for licensing reasons). Market data comes from the third-party provider Twelve Data.' },
      { type: 'steps', items: [
        'Open an instrument to see its candles by timeframe and the coverage the server holds for each timeframe.',
        'Use the watchlist to keep the instruments you follow at hand. The watchlist is stored in your browser only, not on your account.',
      ] },
      { type: 'note', tone: 'info', text: 'You cannot add symbols outside the universe: every symbol a strategy uses is validated against it, so a strategy never scans an instrument without held data.' },
      { type: 'links', items: [{ href: '/markets', label: 'Markets' }] },
    ],
  },
  /* ---------------------------------------------------------------- billing */
  {
    slug: 'plans-and-limits',
    section: 'billing',
    title: 'Plans, limits and what the server enforces',
    summary: 'Free, Pro and Elite: the allowances each plan enforces and how to see your current limits.',
    keywords: 'plan free pro elite limit entitlement strategy limit upgrade',
    blocks: [
      { type: 'list', items: [
        'Free — every account: 1 strategy, 100 backtests a month, 1,000 alerts a month, 1,000 saved setups; manual detection through the workbench; no live scanner.',
        'Pro — 5 strategies, 1,000 backtests and 5,000 alerts a month, 5,000 saved setups, the live scanner, and the “advanced strategies” and “advanced alerts” entitlements.',
        'Elite — unlimited strategies, 5,000 backtests and 10,000 alerts a month, 10,000 saved setups, the live scanner and the same advanced entitlements as Pro.',
      ] },
      { type: 'p', text: 'Starter appears in the plan comparison as “Not available yet”: it is a documented catalogue concept that is not sold in this build and has no separate entitlement tier — the free tier already gives the same one-strategy allowance.' },
      { type: 'p', text: 'Your current limits are shown on the dashboard plan card and in Settings → Subscription. The server enforces them on every write: for example, creating a second strategy on the free tier is refused with “Strategy limit reached. Your plan allows up to 1 strategies.”' },
      { type: 'note', tone: 'info', text: 'The “advanced strategies” and “advanced alerts” entitlements are part of the plan definition and are reported on your account; today they gate nothing beyond what every plan already has. Automated trading is not part of any plan.' },
      { type: 'links', items: [
        { href: '/pricing', label: 'Plans and pricing' },
        { href: '/settings', label: 'Settings → Subscription' },
      ] },
    ],
  },
  {
    slug: 'subscribe-and-pay',
    section: 'billing',
    title: 'Subscribe: checkout, payment and activation',
    summary: 'How the checkout works (Paystack, USD price, exact GHS amount), what sandbox means today, and when a plan becomes active.',
    keywords: 'checkout paystack pay subscription activate GHS USD sandbox',
    blocks: [
      { type: 'steps', items: [
        'Sign in and open Settings → Subscription. The checkout card shows the current mode (sandbox today), the plan prices and the billing disclosures.',
        'Choose Pro or Elite and the interval (monthly or annual), then start the checkout. The server computes the exact amount in GHS from the current reference rate and shows it, with the rate and its timestamp, before you pay.',
        'Complete the payment on Paystack’s hosted checkout. VeltrixEye never sees your card details.',
        'Return to Settings. The state moves from “awaiting verification” to “awaiting activation” once the payment is verified; the operator then activates the subscription and your limits change when the server reports the activated plan.',
      ] },
      { type: 'h', text: 'What exists and what does not' },
      { type: 'list', items: [
        'Existing: checkout (sandbox), verified payment records (read-only, newest 25), a read-only Billing Overview with plan, interval and provider-stated renewal, and your current entitlements.',
        'Existing also: non-immediate cancellation in Settings (stops future renewals; paid access is preserved). Not yet: plan change, payment-method management, invoices, refunds or proration — for those, contact support.',
      ] },
      { type: 'links', items: [
        { href: '/pricing', label: 'Plans and pricing' },
        { href: '/help/billing-problems', label: 'Billing problems' },
        { href: '/support', label: 'Contact support' },
      ] },
    ],
  },
  {
    slug: 'billing-problems',
    section: 'billing',
    title: 'Billing problems',
    summary: 'Payment taken but plan not active, state stuck on awaiting activation, wrong amount, duplicate charge — what to check and what to send support.',
    keywords: 'billing payment stuck activation duplicate refund cancel',
    blocks: [
      { type: 'h', text: 'I paid but my limits did not change' },
      { type: 'p', text: 'This is expected until the operator records the activation. Settings → Subscription shows “Payment evidence recorded — awaiting operator activation” with the evidence; the free-tier limits apply meanwhile. If the state has not changed after a reasonable time, contact support with the e-mail address on the account and the Paystack reference.' },
      { type: 'h', text: 'The amount looks different from the price on the pricing page' },
      { type: 'p', text: 'Prices are in USD and the charge is in GHS at the reference rate fixed at checkout. The exact GHS amount, the rate and its timestamp are shown before you pay and recorded in the verified payment records.' },
      { type: 'h', text: 'I want to cancel, change plan or request a refund' },
      { type: 'p', text: 'There is no in-app flow for these yet. Contact support with the account e-mail and the subscription in question; the operator handles the request. No response time is promised.' },
      { type: 'note', tone: 'warning', text: 'Never send card numbers, passwords or full e-mail links to anyone. Support will never ask for them.' },
      { type: 'links', items: [{ href: '/support', label: 'Contact support' }] },
    ],
  },
  /* ----------------------------------------------------------------- safety */
  {
    slug: 'paper-trading-and-risk-controls',
    section: 'safety',
    title: 'Paper trading and the safety controls',
    summary: 'The risk policy you set, the ceilings the platform enforces, the kill switch and emergency stop — and why no order is ever placed.',
    keywords: 'paper trading risk policy kill switch emergency stop ceilings drawdown simulation',
    blocks: [
      { type: 'p', text: 'The Trading page has three cards. Risk Policy is your server-owned policy within the platform envelope; Paper Execution simulates what would have happened to a setup with that policy; Safety holds the kill switch and the emergency stop.' },
      { type: 'h', text: 'Platform ceilings (cannot be loosened)' },
      { type: 'list', items: [
        'Maximum 1% of equity risked per trade; minimum reward:risk of 1:2.',
        'Maximum daily loss 5% and weekly loss 10% of equity; at most 5 consecutive losses.',
        'At most 5 simultaneous positions; exposure caps per instrument and direction.',
        'Paper equity is a simulation parameter between 100 and 1,000,000 — it is not a broker balance.',
      ] },
      { type: 'p', text: 'A setting above a ceiling is rejected, not clamped. Per-strategy overrides can only tighten the policy. The engine re-applies the ceilings at evaluation time, so a stored row cannot weaken them.' },
      { type: 'h', text: 'Kill switch and emergency stop' },
      { type: 'list', items: [
        'The kill switch refuses every new paper simulation while it is active; clear it from the Safety card when you are ready.',
        'The emergency stop is the one-click halt for paper execution.',
      ] },
      { type: 'note', tone: 'warning', text: 'Paper simulation results are not broker fills and are not a guarantee of future performance. There is no live or automated trading path on any plan, and none is planned to be enabled without a separate, explicit operator decision.' },
      { type: 'links', items: [
        { href: '/trading', label: 'Trading' },
        { href: '/legal/risk', label: 'Risk disclosure' },
      ] },
    ],
  },
  /* -------------------------------------------------------- troubleshooting */
  {
    slug: 'service-waking-up',
    section: 'troubleshooting',
    title: '“The service is waking up” or a page does not load',
    summary: 'Why the first request after a quiet period can be slow, what the app does about it, and when to report it.',
    keywords: 'slow timeout unavailable waking up free tier asleep 500',
    blocks: [
      { type: 'p', text: 'VeltrixEye runs on free-tier infrastructure that sleeps when nobody is using it. The first request after a quiet period has to wake the service, which can take up to about a minute. During that time you may see “The service is waking up or temporarily unreachable. Please try again in a moment.”' },
      { type: 'list', items: [
        'Read-only requests are retried automatically a couple of times with a short back-off; requests that change something are never retried automatically, so a write cannot be duplicated.',
        'Each request is cut after 30 seconds; reload the page and try again rather than submitting repeatedly.',
        'If the message persists for more than a few minutes, report it from the support page with the time and the page.',
      ] },
      { type: 'links', items: [{ href: '/support', label: 'Contact support' }] },
    ],
  },
  {
    slug: 'why-no-alert',
    section: 'troubleshooting',
    title: 'Why did I not get an alert?',
    summary: 'The gates between “my conditions happened” and “an alert reached you”, in the order to check them.',
    keywords: 'no alert missing alert scanner stale quality gate channel',
    blocks: [
      { type: 'steps', items: [
        'Was the strategy published, and does it have the three timeframes? The scanner and workbench evaluate published versions only.',
        'Did a scan run? Live scanning needs Pro or Elite; on the free tier use the workbench to detect manually.',
        'Was the data fresh? Stale, incomplete or missing candles for any required timeframe mean no evaluation — the scanner outcomes list shows the reason.',
        'Did the setup meet your minimum quality score? Below it, the setup is recorded but never becomes an alert.',
        'Is the channel enabled for that strategy (e-mail, webhook, push — Settings → Notifications) and configured on the deployment? The alert detail page shows the delivery status per channel.',
      ] },
      { type: 'links', items: [
        { href: '/help/run-the-scanner', label: 'Run the live scanner' },
        { href: '/help/alerts-delivery', label: 'Alert delivery channels' },
      ] },
    ],
  },
  {
    slug: 'report-an-issue',
    section: 'troubleshooting',
    title: 'How to report an issue',
    summary: 'What to include so a problem can be reproduced — and what never to send.',
    keywords: 'report issue bug contact support screenshot',
    blocks: [
      { type: 'list', items: [
        'The page or action (“Settings → Subscription”, “Run backtest on EURUSD 1h”).',
        'What you expected and what happened, including the exact error text.',
        'The approximate time in UTC and your time zone.',
        'The account e-mail address (never the password).',
        'A screenshot if the problem is visual; the strategy or alert name if it is data-related.',
      ] },
      { type: 'note', tone: 'warning', text: 'Never send your password, a reset or verification link, a webhook secret, or card details. Support will never ask for them.' },
      { type: 'links', items: [{ href: '/support', label: 'Contact support' }] },
    ],
  },
];

export const HELP_FAQ: readonly { q: string; a: string; href: string }[] = [
  { q: 'Does VeltrixEye place trades?', a: 'No. It analyses market data and produces explained setups and alerts. It never connects to a broker or places an order; the paper simulator is a rehearsal tool.', href: '/help/paper-trading-and-risk-controls' },
  { q: 'Is VeltrixEye a signals service or financial advice?', a: 'No. You define the rules; the engine applies them deterministically. VeltrixEye provides information and analysis tools only and does not provide investment advice.', href: '/help/interpret-scanner-results' },
  { q: 'Which markets and timeframes are covered?', a: 'A curated universe of forex majors, gold, BTC and ETH, AAPL, SPY and an index entry, on 14 timeframes from 1 minute to 1 month across three roles.', href: '/help/timeframes-explained' },
  { q: 'What is the difference between the free tier and the paid plans?', a: 'The free tier holds one strategy with manual detection, alerts and 100 backtests a month. Pro and Elite add the live scanner and higher allowances; Elite removes the strategy limit.', href: '/pricing' },
  { q: 'Why is the price in USD but the charge in GHS?', a: 'Prices are defined in USD and Paystack charges in GHS. The exact GHS amount, the rate and its timestamp are shown before you pay.', href: '/pricing' },
  { q: 'I paid — why has my plan not changed?', a: 'Activation is recorded by the operator after the payment is verified. Settings shows the state and the evidence until then.', href: '/help/billing-problems' },
  { q: 'Can I cancel or change my plan in the app?', a: 'Cancellation, yes — Settings → Subscription & billing stops future renewals; access runs to the end of the paid period. Plan changes are handled by support.', href: '/support' },
  { q: 'I did not receive a reset or verification e-mail.', a: 'Check spam, confirm the address, respect the resend cooldown, and contact support if it still does not arrive.', href: '/help/reset-your-password' },
  { q: 'The page says the service is waking up.', a: 'Free-tier infrastructure sleeps when idle; the first request after a quiet period can take up to about a minute. Reload and try again.', href: '/help/service-waking-up' },
  { q: 'Why did the scanner find nothing?', a: 'Usually correct behaviour: conditions not met on closed candles, stale data, or a setup below your minimum quality score. The outcomes list shows which.', href: '/help/why-no-alert' },
];

export function articleBySlug(slug: string): HelpArticle | undefined {
  return HELP_ARTICLES.find((article) => article.slug === slug);
}

export function articlesInSection(section: HelpSectionId): HelpArticle[] {
  return HELP_ARTICLES.filter((article) => article.section === section);
}

export function sectionById(section: HelpSectionId): HelpSection {
  const found = HELP_SECTIONS.find((item) => item.id === section);
  if (!found) throw new Error(`unknown help section "${section}"`);
  return found;
}
