/**
 * B3-2 — copy for the public landing page.
 *
 * Every statement here describes something the application actually ships
 * (routes, engine behaviour and limits are taken from the code and the
 * `docs/` that pin them). Nothing in this file promises profits, signals
 * performance, or a feature the product does not have. The pinned risk
 * sentences in `lib/legal-copy.ts` are rendered verbatim next to the calls
 * to action.
 */

export type LandingFeature = {
  icon: string;
  title: string;
  body: string;
  bullets: string[];
};

export type LandingStep = {
  icon: string;
  title: string;
  body: string;
};

export const HERO = {
  eyebrow: 'Deterministic strategy scanning · explained alerts · paper trading',
  title: 'Turn your own trading rules into explained, scored alerts',
  subtitle:
    'VeltrixEye is a rule-based market scanner. You define a strategy from concrete technical conditions, it evaluates fully closed candles across three timeframes, and every setup it finds comes with entry, stop, targets, reward:risk and a quality score — never a blind signal.',
  primaryCta: { href: '/register', label: 'Create a free account' },
  secondaryCta: { href: '/login', label: 'Sign in' },
  signedInCta: { href: '/dashboard', label: 'Open dashboard' },
  trust: [
    'Analysis only — no orders are ever placed',
    'Risk ceilings enforced server-side',
    'Paper simulation, not broker fills',
  ],
} as const;

export const FEATURE_HEADLINE = {
  title: 'What VeltrixEye does',
  subtitle:
    'One workspace for the whole loop: author a strategy, scan the markets for it, read the setups it produces, backtest the rules, and rehearse them on a paper simulator under hard risk limits.',
};

export const FEATURES: LandingFeature[] = [
  {
    icon: '⌘',
    title: 'Rule-based strategy builder',
    body:
      'Compose a strategy from 19 concrete condition types — liquidity sweeps, break of structure, change of character, order blocks, fair value gaps, supply and demand zones, support and resistance, rejection and engulfing candles, displacement and more — organised in AND/OR rule groups.',
    bullets: [
      'Each condition is required, optional, confirmation or disqualifying',
      'Filters for session, news, volatility and spread',
      'Versions: edit a draft, publish when ready, keep the history',
    ],
  },
  {
    icon: '▶',
    title: 'Three-timeframe workflow',
    body:
      'Every strategy assigns a higher-timeframe bias, a setup timeframe and an entry timeframe. The engine only evaluates candles that have fully closed, so a result computed today is the same result you would get replaying the same data tomorrow.',
    bullets: [
      '14 canonical timeframes from 1 minute to 1 month',
      'Sequential multi-candle anchoring across timeframes',
      'Look-ahead protection in live evaluation and backtests alike',
    ],
  },
  {
    icon: '◐',
    title: 'Market scanner with a stale-data policy',
    body:
      'The scanner evaluates your published strategies across a curated universe of forex, gold, crypto and equity instruments. It refuses to produce anything from stale or incomplete data, records every run, and shows you what it evaluated and why.',
    bullets: [
      'One run at a time, with an append-only run ledger and per-instrument outcomes',
      'Freshness thresholds per timeframe — stale candles mean no alert',
      'Live scanning is included with Pro and Elite',
    ],
  },
  {
    icon: '◎',
    title: 'Explained, scored setups and alerts',
    body:
      'A setup that passes your rules is scored for quality and comes with the levels the engine derived — entry, stop-loss, up to three targets and the resulting reward:risk — plus the conditions that produced it. Turn a setup into an alert when it meets your minimum quality score.',
    bullets: [
      'Your minimum quality score gates what becomes an alert',
      'Alert delivery by e-mail, plus webhook and browser push where configured',
      'An in-app notification inbox and per-alert acknowledgement',
    ],
  },
  {
    icon: '◫',
    title: 'Backtests on the same engine',
    body:
      'Replay a published strategy over historical candles through the exact evaluation, detection and scoring engines the scanner uses. Results are expressed in R with explicit pip costs, so you can compare rulesets honestly.',
    bullets: [
      'Win rate, expectancy, profit factor, maximum drawdown and more',
      'Deterministic: identical inputs give an identical run',
      'Monthly replay allowance by plan',
    ],
  },
  {
    icon: '⚡',
    title: 'Paper trading under hard risk limits',
    body:
      'Rehearse a setup on a paper simulator with a server-owned risk policy: risk per trade, loss limits, exposure and concurrency. The platform ceilings cannot be loosened from the browser, and there is no path from VeltrixEye to a broker or a live order.',
    bullets: [
      'Maximum 1% risk per trade and a minimum 1:2 reward:risk, enforced server-side',
      'Daily and weekly loss limits, kill switch and emergency stop',
      'Automation, live execution and broker execution are unavailable on every plan',
    ],
  },
];

export const HOW_IT_WORKS_HEADLINE = {
  title: 'How it works',
  subtitle: 'A fixed, inspectable pipeline — the same one in live scanning and in backtests.',
};

export const HOW_IT_WORKS: LandingStep[] = [
  {
    icon: '1',
    title: 'Define the rules',
    body:
      'Create a strategy, choose the three timeframe roles, add conditions into rule groups and set the risk model (stop-loss method, buffer, targets, minimum reward:risk and minimum quality score).',
  },
  {
    icon: '2',
    title: 'Publish a version',
    body:
      'Publishing freezes the configuration as a version. The scanner, the detection endpoints and the backtester all evaluate the published version — never an in-progress draft.',
  },
  {
    icon: '3',
    title: 'Scan and detect',
    body:
      'The scanner fetches closed candles for each instrument and timeframe, evaluates the higher-timeframe bias, then the setup conditions, then entry confirmations. Each run records what was fresh, what was stale and what was found.',
  },
  {
    icon: '4',
    title: 'Score and explain',
    body:
      'Every candidate is scored for quality and graded. Levels are derived from the candles themselves — structure, buffers and targets — and the reward:risk is computed from those levels.',
  },
  {
    icon: '5',
    title: 'Alert, review, rehearse',
    body:
      'Qualifying setups can be turned into alerts and delivered to you. Review them in the app, replay the rules in a backtest, or rehearse the outcome on the paper simulator.',
  },
];

export const CONDITION_TYPES: readonly string[] = [
  'Liquidity sweep',
  'Change of character (CHoCH)',
  'Break of structure (BOS)',
  'Break & retest',
  'Order block',
  'Fair value gap',
  'Support level',
  'Resistance level',
  'Supply zone',
  'Demand zone',
  'Rejection candle',
  'Engulfing candle',
  'Displacement',
  'HTF alignment',
  'Risk:reward requirement',
  'Session requirement',
  'News filter',
  'Volatility filter',
  'Spread filter',
];

export const RULES_HEADLINE = {
  title: 'Built from conditions you can read',
  subtitle:
    'No black box. A strategy is a list of named conditions with explicit parameters, so you can see exactly why a setup was — or was not — found.',
  rules: [
    {
      title: 'Rule groups',
      body: 'Conditions sit in ordered groups combined with AND or OR logic; groups are then combined. Order is explicit and versioned.',
    },
    {
      title: 'Four classifications',
      body: 'Required conditions must hold. Confirmation conditions must hold on the entry timeframe. Optional conditions add to the quality score. Disqualifying conditions reject the setup.',
    },
    {
      title: 'Risk model you set',
      body: 'Stop-loss method and buffer, take-profit method with up to three targets in R, minimum reward:risk and the minimum quality score a setup needs before it can become an alert.',
    },
  ],
};

export const TIMEFRAMES_SECTION = {
  title: 'Supported timeframes',
  subtitle:
    'Any timeframe can play any role — for example a 4-hour bias, a 1-hour setup and a 15-minute entry. The scanner supports the full canonical set and normalises input such as “4H” or “60m”.',
  /** The canonical vocabulary from `@veltrixeye/contracts` (`TIMEFRAMES`). Mirrored here; pinned by test/public-site.test.ts. */
  timeframes: ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '8h', '12h', '1d', '3d', '1w', '1M'],
  roles: [
    { label: 'Higher-timeframe bias', body: 'The directional filter. Usually a higher timeframe than the setup, for example 4h or 1d.' },
    { label: 'Setup timeframe', body: 'Where structure and pattern conditions are evaluated, for example 1h.' },
    { label: 'Entry timeframe', body: 'Where confirmation conditions and the precise entry are evaluated, for example 15m or 5m.' },
  ],
};

export const MARKETS_SECTION = {
  title: 'A curated market universe',
  subtitle:
    'VeltrixEye scans a fixed list of instruments rather than every symbol a data vendor offers, so coverage and data quality are explicit. Market data comes from a third-party provider (Twelve Data); the in-app Markets page shows the live list, the candles held and per-instrument coverage.',
  classes: [
    { label: 'Forex majors', body: 'EURUSD, GBPUSD, USDJPY' },
    { label: 'Metals', body: 'Gold (XAUUSD)' },
    { label: 'Crypto', body: 'BTCUSD, ETHUSD' },
    { label: 'Stocks & ETFs', body: 'AAPL, SPY' },
    { label: 'Indices', body: 'SPX500 is listed in the universe but excluded from data ingestion for licensing reasons' },
  ],
  note: 'You cannot add arbitrary vendor symbols: every symbol is validated against the universe, so a strategy never scans an instrument without held data.',
};

export const SAFETY_SECTION = {
  title: 'Safety is a platform property, not a setting',
  subtitle:
    'These ceilings are enforced by the server on every evaluation and on every paper-simulated trade. They cannot be loosened from the browser, and they apply to every plan.',
  items: [
    { label: 'Max risk per trade', value: '1%' },
    { label: 'Minimum reward:risk', value: '1 : 2' },
    { label: 'Max daily loss', value: '5%' },
    { label: 'Max weekly loss', value: '10%' },
    { label: 'Max consecutive losses', value: '5' },
    { label: 'Max open positions', value: '5' },
  ],
  notes: [
    'A kill switch and an emergency stop you control from the Trading page halt paper execution immediately.',
    'Paper equity is a simulation parameter (100 – 1,000,000), never a broker balance.',
    'Automated and live trading are disabled for every account and every plan.',
  ],
};

export const AUDIENCE_SECTION = {
  title: 'Who it is for',
  subtitle: 'VeltrixEye is a tool for traders who already think in rules — and want a machine to apply them consistently.',
  for: [
    'Rule-based technical analysts who trade price action and market structure',
    'Traders who want their criteria scanned consistently across instruments and timeframes',
    'Anyone who wants to validate a ruleset on historical candles before trusting it',
    'Traders rehearsing discipline on a paper simulator with enforced risk limits',
  ],
  notFor: [
    'Anyone looking for a signals service, trade copying or managed accounts',
    'Anyone expecting live or automated order placement — there is none, on any plan',
    'Anyone expecting investment advice — VeltrixEye provides information and analysis tools only',
  ],
};

export const PLANS_TEASER = {
  title: 'Simple plans',
  subtitle:
    'Every account starts on the free tier. Pro and Elite add the live scanner, higher allowances and advanced strategy and alert features. Prices, limits and billing terms are on the pricing page.',
  cta: { href: '/pricing', label: 'See plans and pricing' },
};

export const LANDING_FAQ = [
  {
    q: 'Does VeltrixEye place trades for me?',
    a: 'No. VeltrixEye analyses market data and produces explained setups and alerts. It never connects to a broker and never places an order. The paper simulator is a rehearsal tool, not a trading account.',
  },
  {
    q: 'Is this a signals service?',
    a: 'No. The strategies are yours: you define the conditions, the filters and the risk model, and the engine applies them deterministically. VeltrixEye does not sell or publish trade recommendations.',
  },
  {
    q: 'Why did the scanner not find anything?',
    a: 'A quiet result is usually correct behaviour: no instrument met your conditions on closed candles, the data was stale by the per-timeframe threshold, or the setup scored below your minimum quality score. The scanner page shows what each run evaluated and why it rejected data.',
  },
  {
    q: 'What happens when my session expires?',
    a: 'You are returned to the sign-in page and, after signing in again, back to the page you were on. Nothing is lost: strategies, setups, alerts and backtests are stored server-side.',
  },
] as const;

export const FINAL_CTA = {
  title: 'Start with a free account',
  subtitle:
    'Create one strategy, detect setups and generate alerts on the free tier. Upgrade when you want the live scanner and higher allowances.',
  primary: { href: '/register', label: 'Create a free account' },
  secondary: { href: '/pricing', label: 'Compare plans' },
  help: { href: '/help', label: 'Read the help centre' },
};
