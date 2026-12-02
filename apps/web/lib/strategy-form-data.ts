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
import { ASSET_CLASSES, type NormalizedInstrument } from '@veltrixeye/contracts';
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
 * HTTP status to an `ApiError`) or when an instrument row carries an asset
 * class outside the platform vocabulary (see `normalizeInstrument`); resolves
 * only when both are usable. The editor's `.catch` is the single failure
 * surface for every rejection — it sets the load-error state.
 */
export async function loadStrategyFormData(client: StrategyFormDataApiClient = api): Promise<StrategyFormData> {
  const [meta, { instruments }] = await Promise.all([client.getStrategyMeta(), client.listInstruments()]);
  return { meta, instruments: instruments.map(normalizeInstrument) };
}

/**
 * `GET /api/markets/instruments` rows come from the platform-managed
 * `instruments` table, which does NOT guarantee the contract union: `asset_class`
 * is free text with only a length CHECK (migration 0002) and `display_name` is
 * nullable — the migration seed merely happens to be the only writer today. So
 * the asset class is checked against `ASSET_CLASSES` here and an unknown value
 * FAILS CLOSED (the loader rejects and the editor shows its load-error state)
 * instead of being cast into the union. `displayName` is simply omitted when
 * the column is null.
 */
function normalizeInstrument(instrument: MarketInstrument): NormalizedInstrument {
  const { assetClass, symbol, displayName } = instrument;
  if (!(ASSET_CLASSES as readonly string[]).includes(assetClass)) {
    throw new Error(`Instrument ${symbol} has an asset class outside the platform vocabulary: ${JSON.stringify(assetClass)}`);
  }
  return {
    assetClass: assetClass as NormalizedInstrument['assetClass'],
    symbol,
    ...(displayName ? { displayName } : {}),
  };
}
