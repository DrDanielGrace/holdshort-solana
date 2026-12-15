/*
 * index.mjs - HoldShort Solana HTTP server. Pure node built-ins.
 */
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadEnv, getEnv } from './env.mjs';
import { ROSTER, GROUPS, assetById } from './roster.mjs';
import * as cg from './coingecko.mjs';
import { inspectMint, getWalletBalances, isValidPubkey } from './solana.mjs';
import { getCatalysts, catalystAssessment } from './catalysts.mjs';
import { evaluateTrade, blackboxAppend, verifyBlackboxChain, blackboxTail, paperLog, paperList, markPaperTrade, RULES } from './arbiter.mjs';
import { BLINK_HEADERS, actionsJson, guardActionGet, guardActionPost, jupiterSwapUrl } from './blinks.mjs';

loadEnv();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');

/* ---------------- data assembly ---------------- */

let registryCache = null;
let registryAt = 0;
const REGISTRY_TTL = 300_000;

/* Verified Solana issuer registry across all 9 roster assets. */
export async function getRegistry() {
  if (registryCache && Date.now() - registryAt < REGISTRY_TTL) return registryCache;
  const entries = await Promise.all(ROSTER.map(async a => {
    const r = await cg.rwaDetail(a.id);
    const issuers = r.data ? cg.extractSolanaIssuers(r.data) : [];
    return { asset: a, issuers, error: r.error || null };
  }));
  registryCache = entries;
  registryAt = entries.some(e => e.error) ? Date.now() - REGISTRY_TTL + 15000 : Date.now();
  return entries;
}

async function bulkPrices(mints) {
  const out = {};
  for (let i = 0; i < mints.length; i += 20) {
    const r = await cg.solanaTokenPrices(mints.slice(i, i + 20));
    const attrs = r.data?.data?.attributes;
    if (!attrs) continue;
    for (const mint of mints.slice(i, i + 20)) {
      const price = attrs.token_prices?.[mint];
      out[mint] = {
        priceUsd: price != null ? Number(price) : null,
        volume24hUsd: attrs.h24_volume_usd?.[mint] != null ? Number(attrs.h24_volume_usd[mint]) : null,
        reserveUsd: attrs.total_reserve_in_usd?.[mint] != null ? Number(attrs.total_reserve_in_usd[mint]) : null,
        priceChange24h: attrs.h24_price_change_percentage?.[mint] != null ? Number(attrs.h24_price_change_percentage[mint]) : null,
        fetchedAt: r.fetchedAt || null,
        endpoint: r.endpoint || null
      };
    }
  }
  return out;
}

function spreadBps(prices) {
  const vals = prices.filter(p => p != null && p > 0);
  if (vals.length < 2) return null;
  const min = Math.min(...vals), max = Math.max(...vals);
  return ((max - min) / min) * 10_000;
}

async function buildMarkets() {
  const [marketsRes, registry] = await Promise.all([cg.rwaMarkets(), getRegistry()]);
  const allMints = registry.flatMap(e => e.issuers.map(i => i.mint));
  const prices = await bulkPrices(allMints);

  const assets = registry.map(({ asset, issuers, error }) => {
    const ref = marketsRes.data ? cg.extractMarketData(marketsRes.data, asset.id) : null;
    const issuerViews = issuers.map(i => ({
      ...i,
      ...(prices[i.mint] || { priceUsd: null, volume24hUsd: null, reserveUsd: null })
    }));
    const spread = spreadBps(issuerViews.map(v => v.priceUsd));
    const best = issuerViews
      .filter(v => v.priceUsd != null)
      .sort((a, b) => (b.reserveUsd ?? 0) - (a.reserveUsd ?? 0))[0] || null;
    return {
      id: asset.id, symbol: asset.symbol, name: asset.name, group: asset.group,
      reference: ref ? {
        priceUsd: ref.current_price ?? null,
        marketCap: ref.market_cap ?? null,
        volume24h: ref.total_volume ?? null,
        high24h: ref.high_24h ?? null,
        low24h: ref.low_24h ?? null,
        change24hPct: ref.price_change_percentage_24h ?? null,
        lastUpdated: ref.last_updated ?? null
      } : null,
      issuers: issuerViews,
      issuerCount: issuerViews.length,
      crossIssuerSpreadBps: spread != null ? Math.round(spread * 100) / 100 : null,
      bestVenue: best ? { mint: best.mint, issuer: best.issuer, priceUsd: best.priceUsd, reserveUsd: best.reserveUsd } : null,
      error: error || (marketsRes.error ?? null)
    };
  });

  /* live trap alerts: biggest spread + dead pools + missing prices */
  const alerts = [];
  const sorted = [...assets].sort((a, b) => (b.crossIssuerSpreadBps ?? 0) - (a.crossIssuerSpreadBps ?? 0));
  if (sorted[0]?.crossIssuerSpreadBps != null && sorted[0].crossIssuerSpreadBps > 20) {
    alerts.push({ kind: 'spread', severity: 'warn',
      msg: `${sorted[0].symbol} cross-issuer spread ${sorted[0].crossIssuerSpreadBps.toFixed(0)} bps across verified Solana venues` });
  }
  for (const a of assets) {
    for (const v of a.issuers) {
      if (v.priceUsd != null && a.reference?.priceUsd != null) {
        const dev = Math.abs((v.priceUsd - a.reference.priceUsd) / a.reference.priceUsd) * 10_000;
        if (dev > 250) {
          alerts.push({ kind: 'depeg', severity: 'critical',
            msg: `${v.symbol || a.symbol} (${v.issuer}) trading $${v.priceUsd.toFixed(2)} vs reference $${a.reference.priceUsd.toFixed(2)}, ${dev.toFixed(0)} bps depeg` });
        }
      }
      if (v.volume24hUsd != null && v.volume24hUsd < RULES.MIN_POOL_VOLUME_24H && v.priceUsd != null) {
        alerts.push({ kind: 'dead_pool', severity: 'warn',
          msg: `${v.symbol || a.symbol} (${v.issuer}) 24h volume $${v.volume24hUsd.toFixed(0)}, dead pool` });
      }
    }
  }

  return {
    ts: new Date().toISOString(),
    tier: cg.tier(),
    assets,
    alerts,
    groups: Object.values(GROUPS)
  };
}

function normalizePool(p, mint) {
  const id = 'solana_' + mint;
  const token = p.relationships?.base_token?.data?.id === id ? 'base'
    : p.relationships?.quote_token?.data?.id === id ? 'quote' : null;
  if (!token) return null;
  const a = p?.attributes || {};
  return {
    address: a.address ?? null,
    name: a.name ?? null,
    dex: p?.relationships?.dex?.data?.id ?? null,
    token,
    priceUsd: Number(a[token + '_token_price_usd']) || null,
    reserveUsd: a.reserve_in_usd != null ? Number(a.reserve_in_usd) : null,
    volume24hUsd: a.volume_usd?.h24 != null ? Number(a.volume_usd.h24) : null,
    change24hPct: a.price_change_percentage?.h24 != null ? Number(a.price_change_percentage.h24) : null
  };
}

function rankedPools(r, mint) {
  const active = p => Number(p.volume24hUsd >= RULES.MIN_POOL_VOLUME_24H);
  return (r.data?.data || []).map(p => normalizePool(p, mint))
    .filter(p => p?.address && p.priceUsd > 0)
    .sort((a,b) => active(b) - active(a) || b.reserveUsd - a.reserveUsd)
    .slice(0, 6);
}

async function buildAssetDeepDive(id) {
  const asset = assetById(id);
  if (!asset) return null;
  const [marketsRes, detailRes] = await Promise.all([cg.rwaMarkets(), cg.rwaDetail(id)]);
  const ref = marketsRes.data ? cg.extractMarketData(marketsRes.data, id) : null;
  const issuers = detailRes.data ? cg.extractSolanaIssuers(detailRes.data) : [];

  const issuerViews = await Promise.all(issuers.map(async i => {
    const [poolsRes, audit] = await Promise.all([
      cg.solanaTokenPools(i.mint),
      inspectMint(i.mint)
    ]);
    const pools = rankedPools(poolsRes, i.mint);
    return { ...i, pools, topPool: pools[0] || null, audit, poolsEndpoint: poolsRes.endpoint || null, poolsFetchedAt: poolsRes.fetchedAt || null };
  }));

  /* OHLCV from the deepest pool across issuers */
  let ohlcv = null;
  let ohlcvMeta = null;
  const candidates = issuerViews
    .map(v => ({ ...v.topPool, mint: v.mint, issuer: v.issuer }))
    .filter(p => p.address && p.reserveUsd > 0 && p.volume24hUsd >= RULES.MIN_POOL_VOLUME_24H)
    .sort((a, b) => b.reserveUsd - a.reserveUsd);
  if (candidates.length) {
    const best = candidates[0];
    const r = await cg.solanaPoolOhlcv(best.address, best.token);
    const list = r.data?.data?.attributes?.ohlcv_list;
    if (Array.isArray(list) && list.length) {
      const candles = list.filter(c => c.slice(0,5).every(Number.isFinite) && c[4] > 0).map(c => ({ ts: c[0], open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5] }))
        .sort((a, b) => a.ts - b.ts);
      /* realized annualized vol from hourly log returns (48h sample) */
      let vol = null;
      const rets = [];
      for (let k = 1; k < candles.length; k++) {
        if (candles[k - 1].close > 0 && candles[k].close > 0) {
          rets.push(Math.log(candles[k].close / candles[k - 1].close));
        }
      }
      if (rets.length > 4) {
        const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
        const varr = rets.reduce((s, x) => s + (x - mean) ** 2, 0) / (rets.length - 1);
        vol = Math.sqrt(varr) * Math.sqrt(24 * 365) * 100; // annualized %
      }
      ohlcv = candles;
      ohlcvMeta = {
        pool: best.address, poolName: best.name, dex: best.dex, issuer: best.issuer, mint: best.mint,
        realizedVolAnnualPct: vol != null ? Math.round(vol * 10) / 10 : null,
        high48h: Math.max(...candles.map(c => c.high)),
        low48h: Math.min(...candles.map(c => c.low)),
        endpoint: r.endpoint || null, fetchedAt: r.fetchedAt || null
      };
    } else {
      ohlcvMeta = { pool: best.address, poolName: best.name, dex: best.dex, issuer: best.issuer, mint: best.mint, error: r.error || 'no candles returned' };
    }
  }

  return {
    asset,
    reference: ref ? {
      priceUsd: ref.current_price ?? null, marketCap: ref.market_cap ?? null,
      volume24h: ref.total_volume ?? null, change24hPct: ref.price_change_percentage_24h ?? null,
      lastUpdated: ref.last_updated ?? null
    } : null,
    issuers: issuerViews,
    ohlcv, ohlcvMeta,
    ts: new Date().toISOString()
  };
}

/* ---------------- evaluation orchestration ---------------- */

async function buildEvalContext(input) {
  const asset = assetById(input.assetId);
  const [marketsRes, detailRes, catalysts] = await Promise.all([
    cg.rwaMarkets(), cg.rwaDetail(input.assetId), getCatalysts()
  ]);
  const ref = marketsRes.data ? cg.extractMarketData(marketsRes.data, input.assetId) : null;
  const verifiedMints = detailRes.data ? cg.extractSolanaIssuers(detailRes.data) : [];

  /* pools for the selected mint + siblings for cross-venue routing */
  const allPoolData = await Promise.all(verifiedMints.map(async i => {
    const r = await cg.solanaTokenPools(i.mint);
    const pools = rankedPools(r, i.mint);
    const top = pools[0] || null;
    return { mint: i.mint, issuer: i.issuer, top, pools };
  }));

  const sel = allPoolData.find(p => p.mint === input.mint);
  const pool = sel?.top || null;
  const siblings = allPoolData
    .filter(p => p.mint !== input.mint && p.top)
    .map(p => ({ mint: p.mint, issuer: p.issuer, priceUsd: p.top.priceUsd, reserveUsd: p.top.reserveUsd, volume24hUsd: p.top.volume24hUsd }));

  const audit = verifiedMints.some(m => m.mint === input.mint) ? await inspectMint(input.mint) : null;
  const catalyst = asset ? catalystAssessment(catalysts, asset.symbol) : null;

  return {
    verifiedMints,
    refPrice: ref?.current_price ?? null,
    pool,
    siblings,
    mintAudit: audit,
    catalyst
  };
}

async function runEvaluation(input) {
  const ctx = await buildEvalContext(input);
  const verdict = evaluateTrade(input, ctx);
  blackboxAppend({
    assetId: input.assetId, mint: input.mint, side: verdict.side, orderUsd: verdict.orderUsd,
    verdict: verdict.verdict, reasons: verdict.reasons.map(r => r.code),
    poolPrice: verdict.poolPrice, refPrice: verdict.refPrice, impactBps: verdict.impactBps
  });
  return { ...verdict, jupiterUrl: verdict.verdict === 'CLEARED_TO_EXECUTE' ? jupiterSwapUrl(input.mint, input.side) : null };
}

/* ---------------- paper trades payload (shared) ---------------- */

async function buildPaperTradesPayload(marketsSnapshot) {
  const trades = paperList();
  /* live mark-to-market using the best venue price of each asset */
  const markets = marketsSnapshot || await buildMarkets();
  const marked = trades.map(t => {
    const a = markets.assets.find(x => x.id === t.assetId);
    const live = a?.issuers?.find(i => i.mint === t.mint)?.priceUsd ?? null;
    return markPaperTrade(t, live);
  });
  const totals = marked.reduce((acc, t) => {
    if (t.pnlUsd != null) acc.pnlUsd += t.pnlUsd;
    if (t.edgeUsd != null) acc.edgeUsd += t.edgeUsd;
    return acc;
  }, { pnlUsd: 0, edgeUsd: 0 });
  const complete = marked.length > 0 && marked.every(t => t.edgeUsd != null);
  return { trades: marked.reverse(), count: marked.length, totals: { pnlUsd: complete ? Math.round(totals.pnlUsd * 100) / 100 : null, edgeUsd: complete ? Math.round(totals.edgeUsd * 100) / 100 : null, benchmarkUsd: 0 } };
}

/* ---------------- background RAM pre-warmer ---------------- */

const warm = { markets: null, marketsAt: 0, deep: new Map(), bootstrap: null };
const WARM_ASSETS = ['spacex', 'rocket-lab', 'boeing', 'lockheed-martin', 'palantir'];
const WARM_SERVE_MAX_AGE = 120_000;

function fresh(age) { return age != null && Date.now() - age < WARM_SERVE_MAX_AGE; }

function warmVerdict(deep, catalysts) {
  if (!deep?.issuers?.length) return null;
  const asset = assetById('spacex');
  const best = deep.issuers
    .filter(i => i.topPool?.priceUsd > 0 && i.topPool.volume24hUsd >= 1000)
    .sort((a, b) => (b.topPool.reserveUsd ?? 0) - (a.topPool.reserveUsd ?? 0))[0];
  const mint = best?.mint || deep.issuers[0]?.mint || null;
  if (!mint) return null;
  const sel = deep.issuers.find(i => i.mint === mint);
  const ctx = {
    verifiedMints: deep.issuers,
    refPrice: deep.reference?.priceUsd ?? null,
    pool: sel?.topPool || null,
    siblings: deep.issuers
      .filter(i => i.mint !== mint && i.topPool)
      .map(i => ({ mint: i.mint, issuer: i.issuer, priceUsd: i.topPool.priceUsd, reserveUsd: i.topPool.reserveUsd, volume24hUsd: i.topPool.volume24hUsd })),
    mintAudit: sel?.audit || null,
    catalyst: asset ? catalystAssessment(catalysts, asset.symbol) : null
  };
  const input = { assetId: 'spacex', mint, side: 'BUY', orderUsd: 2500, maxSlippageBps: 100 };
  const v = evaluateTrade(input, ctx);
  return { ...v, jupiterUrl: v.verdict === 'CLEARED_TO_EXECUTE' ? jupiterSwapUrl(mint, 'BUY') : null };
}

async function buildBootstrapSnapshot() {
  const [markets, deep, catalysts] = await Promise.all([
    buildMarkets(), buildAssetDeepDive('spacex'), getCatalysts()
  ]);
  const verdict = deep ? warmVerdict(deep, catalysts) : null;
  const paperTrades = await buildPaperTradesPayload(markets);
  const chain = verifyBlackboxChain();
  const blackbox = { ...chain, entries: chain.intact ? blackboxTail(25) : [] };
  const payload = { ts: new Date().toISOString(), markets, deep, verdict, catalysts, paperTrades, blackbox };
  const jsonBuf = Buffer.from(JSON.stringify(payload));
  return { payload, jsonBuf, gzBuf: zlib.gzipSync(jsonBuf), builtAt: Date.now() };
}

async function warmBootstrap() {
  try {
    const snap = await buildBootstrapSnapshot();
    warm.bootstrap = snap;
    warm.markets = snap.payload.markets;
    warm.marketsAt = snap.builtAt;
    /* warm the other demo assets in parallel so asset clicks hit RAM */
    const others = WARM_ASSETS.filter(id => id !== 'spacex');
    await Promise.all(others.map(async id => {
      try {
        const d = await buildAssetDeepDive(id);
        if (d) warm.deep.set(id, { at: Date.now(), data: d });
      } catch { /* keep serving previous warm copy */ }
    }));
    if (snap.payload.deep) warm.deep.set('spacex', { at: Date.now(), data: snap.payload.deep });
  } catch { /* upstream hiccup: keep serving previous snapshot */ }
}

function startWarmer() {
  warmBootstrap();
  setInterval(warmBootstrap, 30_000).unref();
}

/* ---------------- tiny http helpers ---------------- */

function gzipOk(req) {
  return /\bgzip\b/.test(req.headers['accept-encoding'] || '');
}

function sendJson(req, res, status, obj, extraHeaders = {}) {
  let buf = Buffer.from(JSON.stringify(obj));
  const headers = { 'content-type': 'application/json; charset=utf-8', ...extraHeaders };
  if (gzipOk(req) && buf.length > 256) {
    buf = zlib.gzipSync(buf);
    headers['content-encoding'] = 'gzip';
    headers['vary'] = 'Accept-Encoding';
  }
  res.writeHead(status, headers);
  res.end(buf);
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 32_768) req.destroy(); });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}') || {}); } catch { resolve({}); }
    });
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon' };

/* static files are pre-gzipped in RAM after first read, invalidated by mtime */
const staticCache = new Map();
function staticEntry(target) {
  let mtime = 0;
  try { mtime = fs.statSync(target).mtimeMs; } catch { return null; }
  const hit = staticCache.get(target);
  if (hit && hit.mtime === mtime) return hit;
  let raw;
  try { raw = fs.readFileSync(target); } catch { return null; }
  const ext = path.extname(target);
  const compressible = ['.html', '.js', '.css', '.svg', '.json'].includes(ext);
  const entry = { mtime, raw, gz: compressible && raw.length > 256 ? zlib.gzipSync(raw) : null, ext };
  staticCache.set(target, entry);
  return entry;
}

function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel === '/favicon.ico') rel = '/icon.svg';
  const target = path.normalize(path.join(PUBLIC, rel));
  if (!target.startsWith(PUBLIC + path.sep)) { res.writeHead(403); res.end('forbidden'); return; }
  const entry = staticEntry(target);
  if (!entry) { res.writeHead(404); res.end('not found'); return; }
  const headers = { 'content-type': MIME[entry.ext] || 'application/octet-stream' };
  /* versioned assets are immutable forever; html always revalidates */
  if (url.searchParams.has('v')) headers['cache-control'] = 'public, max-age=31536000, immutable';
  else headers['cache-control'] = entry.ext === '.html' ? 'no-cache' : 'public, max-age=300';
  let body = entry.raw;
  if (entry.gz && gzipOk(req)) {
    body = entry.gz;
    headers['content-encoding'] = 'gzip';
    headers['vary'] = 'Accept-Encoding';
  }
  res.writeHead(200, headers);
  res.end(body);
}

/* ---------------- routes ---------------- */

export function createServer() {
  // Bound journal writes and public RPC queries per client, including behind Caddy.
  const visitors = new Map();
  setInterval(() => visitors.clear(), 60000).unref();
  return http.createServer(async (req, res) => {
    try {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;

    if (p === '/api/actions/guard' || p === '/actions.json') {
      for (const [name,value] of Object.entries(BLINK_HEADERS)) res.setHeader(name,value);
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    }
    if (req.method === 'POST' || p.startsWith('/api/wallet/')) {
      const ip = req.headers['x-forwarded-for']?.split(',').at(-1) || req.socket.remoteAddress;
      visitors.set(ip, (visitors.get(ip) || 0) + 1);
      if (visitors.get(ip) > 60) return sendJson(req, res,429,{message:'Try again in a minute'});
    }
      if (p === '/api/health') {
        const chain = verifyBlackboxChain();
        return sendJson(req, res, 200, {
          ok: true, service: 'holdshort-sol', ts: new Date().toISOString(),
          coingeckoTier: cg.tier(), blackbox: { intact: chain.intact, count: chain.count },
          roster: ROSTER.length, uptimeSec: Math.round(process.uptime())
        });
      }

      if (p === '/api/bootstrap') {
        let snap = warm.bootstrap;
        if (!snap || !fresh(snap.builtAt)) {
          try { snap = await buildBootstrapSnapshot(); } catch { return sendJson(req, res, 503, { error: 'bootstrap warming, retry shortly' }); }
        }
        const gz = gzipOk(req);
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          ...(gz ? { 'content-encoding': 'gzip', 'vary': 'Accept-Encoding' } : {})
        });
        return res.end(gz ? snap.gzBuf : snap.jsonBuf);
      }

      if (p === '/api/markets') {
        if (warm.markets && fresh(warm.marketsAt)) return sendJson(req, res, 200, warm.markets);
        return sendJson(req, res, 200, await buildMarkets());
      }

      if (p.startsWith('/api/asset/')) {
        const id = decodeURIComponent(p.split('/').pop());
        const hit = warm.deep.get(id);
        const deep = hit && fresh(hit.at) ? hit.data : await buildAssetDeepDive(id);
        if (!deep) return sendJson(req, res, 404, { error: 'unknown asset id' });
        return sendJson(req, res, 200, deep);
      }

      if (p === '/api/evaluate' && req.method === 'POST') {
        const body = await readBody(req);
        if (!assetById(body.assetId) || typeof body.mint !== 'string' || !/^[A-Za-z0-9]{32,48}$/.test(body.mint) ||
            !(body.orderUsd >= 0.01 && body.orderUsd <= 1e8) ||
            !['BUY','SELL'].includes(body.side ?? 'BUY') ||
            !((body.maxSlippageBps ?? 100) >= 1 && (body.maxSlippageBps ?? 100) <= 1000)) {
          return sendJson(req, res, 400, { error: 'Check asset, mint, side, size and cost limit' });
        }
        const v = await runEvaluation({
          assetId: body.assetId, mint: body.mint,
          side: body.side === 'SELL' ? 'SELL' : 'BUY',
          orderUsd: Number(body.orderUsd) || 0,
          maxSlippageBps: Number(body.maxSlippageBps) || undefined
        });
        return sendJson(req, res, 200, v);
      }

      if (p === '/api/catalysts') {
        const cat = await getCatalysts();
        return sendJson(req, res, 200, cat);
      }

      if (p === '/api/blackbox') {
        const chain = verifyBlackboxChain();
        return sendJson(req, res, 200, { ...chain, entries: chain.intact ? blackboxTail(25) : [] });
      }

      if (p === '/api/paper-trades' && req.method === 'GET') {
        return sendJson(req, res, 200, await buildPaperTradesPayload());
      }


      if (p === '/api/paper-trades' && req.method === 'POST') {
        const body = await readBody(req);
        if (!assetById(body.assetId) || typeof body.mint !== 'string' || !/^[A-Za-z0-9]{32,48}$/.test(body.mint) ||
            !(body.orderUsd >= 0.01 && body.orderUsd <= 1e8) ||
            !['BUY','SELL'].includes(body.side ?? 'BUY') ||
            !((body.maxSlippageBps ?? 100) >= 1 && (body.maxSlippageBps ?? 100) <= 1000)) {
          return sendJson(req, res, 400, { error: 'Check asset, mint, side, size and cost limit' });
        }
        const orderUsd = Number(body.orderUsd) || 0;
        if (!(orderUsd > 0)) return sendJson(req, res, 400, { error: 'orderUsd must be positive' });
        const input = {assetId:body.assetId, mint:body.mint, orderUsd, side:body.side ?? 'BUY',
          maxSlippageBps:Number(body.maxSlippageBps ?? 100)};
        const ctx = await buildEvalContext(input);
        const v = evaluateTrade(input, ctx);
        if (!ctx.verifiedMints.some(i => i.mint === body.mint)) return sendJson(req, res,400,{error:'Unknown mint'});
        if (body.verdict && body.verdict !== v.verdict) return sendJson(req, res,409,{error:'Verdict changed. Run the check again.'});
        const hold = v.verdict === 'HOLD_SHORT_VETO';
        const entryPrice = v.poolPrice;
        const trade = paperLog({
          ...input, ts:new Date().toISOString(), side:hold ? 'HOLD_SHORT' : input.side,
          entryPrice, slippageUsd:hold ? 0 : v.slippageUsd, impactBps:v.impactBps, verdict:v.verdict
        });
        blackboxAppend({
          assetId: body.assetId, mint: body.mint, side: trade.side, orderUsd,
          verdict: `PAPER_${trade.side}`, reasons: ['PAPER_TRADE_LOGGED'],
          poolPrice: entryPrice, refPrice: v.refPrice, impactBps: trade.impactBps
        });
        return sendJson(req, res, 200, { ok: true, trade });
      }

      if (p.startsWith('/api/wallet/')) {
        const pubkey = decodeURIComponent(p.split('/').pop());
        if (!isValidPubkey(pubkey)) return sendJson(req, res, 400, { error: 'invalid Solana address' });
        const registry = await getRegistry();
        const knownMints = registry.flatMap(e => e.issuers.map(i => i.mint));
        const out = await getWalletBalances(pubkey, knownMints);
        /* annotate aerospace holdings with symbols */
        if (out.tokens) {
          const mintMap = {};
          for (const e of registry) for (const i of e.issuers) mintMap[i.mint] = { symbol: i.symbol, issuer: i.issuer, assetId: e.asset.id };
          for (const t of out.tokens) Object.assign(t, mintMap[t.mint] || {});
        }
        return sendJson(req, res, 200, out);
      }

      /* ---- Solana Actions / Blinks ---- */
      if (p === '/actions.json') {
        return sendJson(req, res, 200, actionsJson(), BLINK_HEADERS);
      }

      if (p === '/api/actions/guard' && ['GET','POST'].includes(req.method)) {
        const q = url.searchParams;
        const asset = assetById(q.get('asset') || 'spacex');
        const usd = Number(q.get('usd') ?? 2500);
        if (!asset || !(usd >= 0.01 && usd <= 1e8)) return sendJson(req, res,400,{message:'Invalid asset or size'});
        const chosen = q.get('mint');
        const limit = Number(q.get('limit') ?? 100);
        if (!(limit >= 1 && limit <= 1000) || (chosen && !isValidPubkey(chosen))) return sendJson(req, res,400,{message:'Invalid mint or limit'});
        if (req.method === 'GET') return sendJson(req, res,200,guardActionGet({asset,usd,chosen,limit}));
        const { account } = await readBody(req);
        if (!isValidPubkey(account)) return sendJson(req, res,400,{message:'Invalid mainnet address'});
        const market = (await buildMarkets()).assets.find(a => a.id === asset.id);
        const mint = chosen || market.bestVenue?.mint || market.issuers[0]?.mint;
        if (!mint) return sendJson(req, res,400,{message:'No registered Solana mint'});
        const verdict = await runEvaluation({assetId:asset.id,mint,side:'BUY',orderUsd:usd,maxSlippageBps:limit});
        return sendJson(req, res,200,guardActionPost({verdict,mint,assetLabel:asset.symbol}));
      }

      if (p.startsWith('/api/')) {
        return sendJson(req, res, 404, { error: 'unknown endpoint' });
      }

      /* static + proxy-subpath support: /holdshort-sol/... also serves the app */
      url.pathname = p.replace(/^\/holdshort-sol(?=\/|$)/, '') || '/';
      serveStatic(req, res, url);
    } catch (e) {
      sendJson(req, res, e instanceof URIError || e.code === 'ERR_INVALID_URL' ? 400 : 500, { error: 'Request failed' });
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const server = createServer();
  startWarmer();
  const port = getEnv().port;
  server.listen(port, '127.0.0.1', () => {
    console.log(`[holdshort-solana] flight deck online on http://localhost:${port} (CoinGecko tier: ${cg.tier()})`);
  });
}
