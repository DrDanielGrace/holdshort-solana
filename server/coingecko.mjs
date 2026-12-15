/*
 * coingecko.mjs - Live CoinGecko Analyst Pro API client.
 *
 * - TTL cache with request coalescing and fail-closed expiry
 * - graceful public-tier fallback when no Pro key is configured
 * - endpoint telemetry: every figure served cites its exact endpoint + timestamp
 * - NEVER logs or exposes the API key
 */
import { getEnv } from './env.mjs';

const TTL = {
  prices: 45_000,
  pools: 45_000,
  mints: 300_000,
  ohlcv: 120_000
};

const cache = new Map();        // key -> { data, at, ttl, endpoint }
const endpointLog = [];         // provenance: { endpoint, at, status }
const MAX_LOG = 300;

function logEndpoint(endpoint, status) {
  endpointLog.push({ endpoint, at: new Date().toISOString(), status });
  if (endpointLog.length > MAX_LOG) endpointLog.shift();
}

export function endpointProvenance() {
  return endpointLog.slice(-80).reverse();
}

function cacheKey(url) { return url; }

const pending = new Map();
function fetchJson(url, options) {
  if (!pending.has(url)) pending.set(url, request(url, options).finally(() => pending.delete(url)));
  return pending.get(url);
}

async function request(url, { ttl, headers = {}, timeoutMs = 9000 } = {}) {
  const key = cacheKey(url);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) {
    return { data: hit.data, cached: true, endpoint: hit.endpoint, fetchedAt: new Date(hit.at).toISOString() };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    const status = res.status;
    logEndpoint(url.replace(/\?.*$/, '?…'), status);
    if (!res.ok) {
      return { data: null, error: `HTTP ${status}`, endpoint: url };
    }
    const data = await res.json();
    cache.set(key, { data, at: Date.now(), ttl, endpoint: url });
    return { data, cached: false, endpoint: url, fetchedAt: new Date().toISOString() };
  } catch (e) {
    logEndpoint(url.replace(/\?.*$/, '?…'), 'error');
    return { data: null, error: String(e.message || e), endpoint: url };
  } finally {
    clearTimeout(timer);
  }
}

function headers() {
  const { coingeckoKey } = getEnv();
  const h = { accept: 'application/json' };
  if (coingeckoKey) h['x-cg-pro-api-key'] = coingeckoKey;
  return h;
}

function base() {
  const { coingeckoKey, coingeckoBase } = getEnv();
  return coingeckoKey ? coingeckoBase : 'https://api.coingecko.com/api/v3';
}

function onchainBase() {
  const { coingeckoKey } = getEnv();
  return coingeckoKey ? base() : 'https://api.geckoterminal.com/api/v2';
}

export function tier() {
  return getEnv().coingeckoKey ? 'Analyst Pro' : 'Public';
}

async function cgFetch(pathname, ttl) {
  const url = `${base()}${pathname}`;
  const { coingeckoKey } = getEnv();
  if (coingeckoKey) {
    return fetchJson(url, { ttl, headers: headers() });
  }
  return fetchJson(url, { ttl });
}

async function onchainFetch(pathname, ttl) {
  const url = onchainBase() + (getEnv().coingeckoKey ? pathname : pathname.slice(8));
  const { coingeckoKey } = getEnv();
  if (coingeckoKey) return fetchJson(url, { ttl, headers: headers() });
  return fetchJson(url, { ttl });
}

/* ---- 1. RWA markets: aggregated tokenized stock reference data ---- */
export async function rwaMarkets() {
  const r = await cgFetch('/rwas/markets?asset_type=stock&per_page=250&page=1', TTL.prices);
  return r;
}

/* ---- 2. RWA detail incl. verified per-chain issuer token mints ---- */
export async function rwaDetail(id) {
  return cgFetch(`/rwas/${encodeURIComponent(id)}?tokens=true`, TTL.mints);
}

/* ---- 3. bulk live Solana on-chain token prices ---- */
export async function solanaTokenPrices(mints) {
  if (!mints.length) return { data: null, error: 'no mints' };
  const joined = mints.join(',');
  return onchainFetch(
    `/onchain/simple/networks/solana/token_price/${joined}?include_24hr_vol=true&include_24hr_price_change=true&include_total_reserve_in_usd=true`,
    TTL.prices
  );
}

/* ---- 4. top Solana DEX pools for a mint ---- */
export async function solanaTokenPools(mint) {
  return onchainFetch(`/onchain/networks/solana/tokens/${encodeURIComponent(mint)}/pools?page=1`, TTL.pools);
}

/* ---- 5. 48h hourly OHLCV candles for a pool ---- */
export async function solanaPoolOhlcv(poolAddress, token = 'base') {
  return onchainFetch(`/onchain/networks/solana/pools/${encodeURIComponent(poolAddress)}/ohlcv/hour?aggregate=1&limit=48&include_empty_intervals=true&token=${token}`, TTL.ohlcv);
}

/* ---------------- normalisation helpers ---------------- */

/* Extract the verified Solana issuer tokens for one RWA detail response. */
export function extractSolanaIssuers(detailJson) {
  const out = [];
  const tokens = detailJson?.tokens || detailJson?.data?.tokens || [];
  for (const t of tokens) {
    const mint = t?.platforms?.solana;
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) continue;
    out.push({
      tokenId: t.id || null,
      symbol: t.symbol || null,
      name: t.name || null,
      mint,
      issuer: t?.issuer_details?.name || 'Unknown issuer'
    });
  }
  return out;
}

/* Extract aggregated market data for one asset id from /rwas/markets. */
export function extractMarketData(marketsJson, assetId) {
  const list = Array.isArray(marketsJson) ? marketsJson : (marketsJson?.data || marketsJson?.rwas || []);
  for (const entry of list) {
    if (entry?.id === assetId || entry?.asset_id === assetId) {
      return entry?.tokenized_market_data || entry?.market_data || null;
    }
  }
  return null;
}
