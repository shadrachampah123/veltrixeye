/**
 * Strategy-editor vocabulary loading.
 *
 * The editor needs two authenticated reads before it can render: the strategy
 * vocabulary (`GET /api/strategies/meta`: timeframes, condition types, risk
 * methods) and the platform instrument list (`GET /api/markets/instruments`).
 *
 * Both go through the shared API client on purpose. The client throws an
 * `ApiError` for ANY non-2xx response (an expired session is a 401, a server
 * fault is a 500), so the editor shows its "failed to load" state. Reading the
 * raw response body instead — `fetch(...).then((r) => r.json())` — resolves
 * the error body `{ error: { … } }` as if it were data: `meta.timeframes` is
 * then `undefined`, `instruments` is `undefined`, and the first render that
 * maps either one throws a TypeError (a blank page) instead of an error.
 *
 * Request budget: exactly 2, issued in parallel.
 */
import type { NormalizedInstrument } from '@veltrixeye/contracts';
import { api, type MarketInstrument, type StrategyMetaDto } from './api';

export type StrategyFormDataApiClient = Pick<typeof api, 'getStrategyMeta' | 'listInstruments'>;

export interface StrategyFormData {
  meta: StrategyMetaDto;
  /** Platform instruments in the contracts' normalized shape, in API order. */
  instruments: NormalizedInstrument[];
}

/**
 * Load the editor vocabulary and the instrument list together.
 *
 * Rejects when either request fails (the API client has already mapped the
 * HTTP status to an `ApiError`); resolves only when both are usable.
 */
export async function loadStrategyFormData(client: StrategyFormDataApiClient = api): Promise<StrategyFormData> {
  const [meta, { instruments }] = await Promise.all([client.getStrategyMeta(), client.listInstruments()]);
  return { meta, instruments: instruments.map(normalizeInstrument) };
}

/**
 * `GET /api/markets/instruments` rows come from the platform-managed
 * `instruments` table (`asset_class` is CHECK-constrained, `display_name` is
 * NOT NULL), so the API shape is already the contract shape; this only
 * re-expresses it without the HTTP-level `| null` width.
 */
function normalizeInstrument(instrument: MarketInstrument): NormalizedInstrument {
  const { assetClass, symbol, displayName } = instrument;
  return {
    assetClass: assetClass as NormalizedInstrument['assetClass'],
    symbol,
    ...(displayName ? { displayName } : {}),
  };
}
