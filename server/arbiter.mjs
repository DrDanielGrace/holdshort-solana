/*
 * arbiter.mjs - Deterministic 6-Rule "Hold Short" Pre-Trade Safety Arbiter
 *               + SHA-256 hash-chained black-box ledger
 *               + Do-Nothing paper-trade benchmark math.
 *
 * Pure deterministic functions: same inputs -> same verdict, always.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA_DIR = process.env.HOLDSHORT_DATA || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const BLACKBOX_FILE = path.join(DATA_DIR, 'blackbox.json');
const PAPER_FILE = path.join(DATA_DIR, 'papertrades.json');

/* ---------------- thresholds ---------------- */
export const RULES = {
  MIN_POOL_RESERVE_USD: 25_000,
  HARD_ORDER_SHARE: 0.05,      // order > 5% of reserve -> veto
  WARN_ORDER_SHARE: 0.015,     // order > 1.5% of reserve -> warn
  DEFAULT_MAX_SLIPPAGE_BPS: 100,
  DEPEG_VETO_BPS: 250,         // >2.5% divergence -> veto
  DEPEG_WARN_BPS: 50,          // 50-250 bps -> better venue warning
  MIN_POOL_VOLUME_24H: 1_000
};

/* ---------------- sha256 black box ---------------- */

function sha256hex(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

const ZERO_HASH = '0'.repeat(64);

function canonical(entry) {
  return JSON.stringify({
    seq: entry.seq, ts: entry.ts, assetId: entry.assetId, mint: entry.mint,
    side: entry.side, orderUsd: entry.orderUsd, verdict: entry.verdict,
    reasons: entry.reasons, poolPrice: entry.poolPrice, refPrice: entry.refPrice,
    impactBps: entry.impactBps, prevHash: entry.prevHash
  });
}

function loadChain() {
  try {
    const raw = JSON.parse(fs.readFileSync(BLACKBOX_FILE, 'utf8'));
    if (Array.isArray(raw.entries)) return raw.entries;
    throw new Error('Invalid ledger');
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

function saveChain(entries) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = BLACKBOX_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ entries }, null, 0));
  fs.renameSync(tmp, BLACKBOX_FILE);
}

export function blackboxAppend(input) {
  const entries = loadChain();
  const prevHash = entries.length ? entries[entries.length - 1].hash : ZERO_HASH;
  const entry = {
    seq: entries.length + 1,
    ts: input.ts || new Date().toISOString(),
    assetId: input.assetId ?? null,
    mint: input.mint ?? null,
    side: input.side ?? null,
    orderUsd: input.orderUsd ?? null,
    verdict: input.verdict ?? null,
    reasons: input.reasons ?? [],
    poolPrice: input.poolPrice ?? null,
    refPrice: input.refPrice ?? null,
    impactBps: input.impactBps ?? null,
    prevHash
  };
  entry.hash = sha256hex(prevHash + canonical(entry));
  entries.push(entry);
  saveChain(entries);
  return entry;
}

export function verifyBlackboxChain() {
  let entries;
  try { entries = loadChain(); }
  catch { return { intact:false, count:null, headHash:null }; }
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const expectedPrev = i === 0 ? ZERO_HASH : entries[i - 1].hash;
    if (!e || e.seq !== i + 1 || e.prevHash !== expectedPrev) {
      return { intact: false, count: entries.length, corruptedAt: i + 1, headHash: entries.at(-1)?.hash || null };
    }
    if (sha256hex(e.prevHash + canonical(e)) !== e.hash) {
      return { intact: false, count: entries.length, corruptedAt: i + 1, headHash: entries.at(-1)?.hash || null };
    }
  }
  return { intact: true, count: entries.length, headHash: entries.length ? entries.at(-1).hash : null };
}

export function blackboxTail(n = 25) {
  return loadChain().slice(-n).reverse();
}

/* ---------------- the 6 rules ---------------- */

function bpsDeviation(a, b) {
  if (a == null || b == null || b === 0) return null;
  return ((a - b) / b) * 10_000;
}

function num(x) {
  if (x == null) return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}

/**
 * evaluateTrade - deterministic arbiter.
 *
 * @param {object} input   { assetId, mint, side, orderUsd, maxSlippageBps }
 * @param {object} ctx     pre-fetched context:
 *   verifiedMints:   [{ mint, issuer, symbol }]   from /rwas/{id}?tokens=true
 *   refPrice:        CoinGecko aggregated RWA reference price (USD)
 *   pool:            { address, name, dex, priceUsd, reserveUsd, volume24hUsd }
 *   siblings:        [{ mint, issuer, priceUsd, reserveUsd, volume24hUsd }] live cross-issuer picture
 *   mintAudit:       Solana RPC inspectMint() result (or null)
 *   catalyst:        catalystAssessment() result (or null)
 *   dexFeeBps:       estimated DEX fee (default 25 for *clmm, else 30)
 */
export function evaluateTrade(input, ctx) {
  const reasons = [];
  const orderUsd = num(input.orderUsd) ?? 0;
  const maxSlippageBps = num(input.maxSlippageBps) ?? RULES.DEFAULT_MAX_SLIPPAGE_BPS;
  let veto = !(orderUsd > 0 && maxSlippageBps > 0 && maxSlippageBps < 10000);
  if (veto) reasons.push({rule:'DEPTH_GATE',code:'VETO_INVALID_INPUT',detail:'Invalid size or cost limit.'});
  let warn = false;

  /* ---- Rule 1: verified mint & SPL authority ---- */
  const verified = (ctx.verifiedMints || []).find(m => m.mint === input.mint);
  if (!verified) {
    veto = true;
    reasons.push({ rule: 'MINT_AUDIT', code: 'VETO_UNVERIFIED_MINT',
      detail: `Mint ${input.mint} is not a CoinGecko-verified Solana issuer mint for ${input.assetId}. Check the address and registry availability.` });
  } else {
    reasons.push({ rule: 'MINT_AUDIT', code: 'PASS_VERIFIED_MINT',
      detail: `Verified ${verified.issuer} mint pinned by CoinGecko /rwas/${input.assetId}?tokens=true.` });
    if (!ctx.mintAudit?.verifiedOnChain) {
      veto = true;
      reasons.push({ rule:'MINT_AUDIT', code:'VETO_RPC_UNVERIFIED', detail:'Mainnet mint verification unavailable.' });
    } else {
      if (ctx.mintAudit.freezeAuthority || ctx.mintAudit.mintAuthority) {
        reasons.push({ rule: 'MINT_AUDIT', code: 'INFO_REGULATED_ISSUER',
          detail: `${ctx.mintAudit.isToken2022 ? 'Token-2022' : 'SPL'} · issuer retains mint or freeze control.` });
      } else {
        reasons.push({ rule: 'MINT_AUDIT', code: 'INFO_AUTHORITIES_RENOUNCED',
          detail: 'Mint and freeze authorities renounced on-chain.' });
      }
    }
  }

  /* ---- Rule 2: pool liquidity depth gate ---- */
  const reserveUsd = num(ctx.pool?.reserveUsd);
  if (reserveUsd != null) {
    if (reserveUsd < RULES.MIN_POOL_RESERVE_USD) {
      veto = true;
      reasons.push({ rule: 'DEPTH_GATE', code: 'VETO_THIN_LIQUIDITY',
        detail: `Pool reserve $${Math.round(reserveUsd).toLocaleString("en-US")} below $${RULES.MIN_POOL_RESERVE_USD.toLocaleString()} minimum.` });
    } else if (orderUsd > reserveUsd * RULES.HARD_ORDER_SHARE) {
      veto = true;
      reasons.push({ rule: 'DEPTH_GATE', code: 'VETO_THIN_LIQUIDITY',
        detail: `Order $${orderUsd.toLocaleString()} exceeds 5% of pool reserve ($${Math.round(reserveUsd * RULES.HARD_ORDER_SHARE).toLocaleString("en-US")}).` });
    } else if (orderUsd > reserveUsd * RULES.WARN_ORDER_SHARE) {
      warn = true;
      reasons.push({ rule: 'DEPTH_GATE', code: 'WARN_TIGHT_DEPTH',
        detail: `Order exceeds 1.5% of pool reserve — consider clipping into smaller tranches.` });
    } else {
      reasons.push({ rule: 'DEPTH_GATE', code: 'PASS_DEPTH', detail: `Order is ${(100 * orderUsd / reserveUsd).toFixed(2)}% of pool reserve.` });
    }
  } else {
    veto = true;
    reasons.push({ rule: 'DEPTH_GATE', code: 'VETO_NO_DEPTH_DATA', detail: 'Pool reserve unavailable — depth gate inconclusive.' });
  }

  /* ---- Rule 3: Modelled AMM slippage & fee budget ---- */
  let impactBps = null;
  let totalExecutionCostBps = null;
  let slippageUsd = null;
  let safeOrderUsd = null;
  const dexFeeBps = ctx.dexFeeBps ?? (/clmm/i.test(ctx.pool?.dex || '') ? 25 : 30);
  if (reserveUsd > 0 && orderUsd > 0) {
    // Balanced pool proxy. Reported TVL includes both sides.
    const depth = reserveUsd / 2;
    impactBps = (orderUsd / (depth + orderUsd)) * 10_000;
    totalExecutionCostBps = Math.min(10000, impactBps + dexFeeBps);
    slippageUsd = orderUsd * totalExecutionCostBps / 10_000;
    // max order keeping impact within budget: x/(r+x)*10000 = maxSlippage - fee
    const budget = Math.max(0, maxSlippageBps - dexFeeBps);
    safeOrderUsd = budget > 0 && reserveUsd >= RULES.MIN_POOL_RESERVE_USD ? Math.min(reserveUsd * RULES.HARD_ORDER_SHARE, depth * budget / (10000 - budget)) : 0;
    if (impactBps + dexFeeBps > maxSlippageBps) {
      veto = true;
      reasons.push({ rule: 'SLIPPAGE_GATE', code: 'VETO_SLIPPAGE_EXCEEDED',
        detail: `Impact ${impactBps.toFixed(0)} bps + fee ${dexFeeBps} bps = ${totalExecutionCostBps.toFixed(0)} bps exceeds tolerance ${maxSlippageBps} bps. Depth & cost limit ≈ $${Math.floor(safeOrderUsd).toLocaleString()}.` });
    } else {
      reasons.push({ rule: 'SLIPPAGE_GATE', code: 'PASS_SLIPPAGE',
        detail: `Execution cost ${totalExecutionCostBps.toFixed(0)} bps (impact ${impactBps.toFixed(0)} + fee ${dexFeeBps}) within ${maxSlippageBps} bps tolerance. Cost ≈ $${slippageUsd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}.` });
    }
  } else {
    veto = true;
    reasons.push({ rule: 'SLIPPAGE_GATE', code: 'VETO_NO_SLIPPAGE_DATA', detail: 'Cannot compute slippage without pool reserve.' });
  }

  /* ---- Rule 4: cross-issuer depeg & reference divergence ---- */
  const poolPrice = num(ctx.pool?.priceUsd);
  const refPrice = num(ctx.refPrice);
  let deviationBps = null;
  if (poolPrice > 0 && refPrice > 0) {
    deviationBps = bpsDeviation(poolPrice, refPrice);
    if (Math.abs(deviationBps) > RULES.DEPEG_VETO_BPS) {
      veto = true;
      reasons.push({ rule: 'DEPEG_GATE', code: 'VETO_POOL_DEPEG',
        detail: `Pool $${poolPrice.toFixed(2)} deviates ${deviationBps.toFixed(0)} bps from CoinGecko reference $${refPrice.toFixed(2)} — depeg beyond 250 bps.` });
    } else if (Math.abs(deviationBps) > RULES.DEPEG_WARN_BPS) {
      warn = true;
      reasons.push({ rule: 'DEPEG_GATE', code: 'WARN_REF_DIVERGENCE',
        detail: `Pool deviates ${deviationBps.toFixed(0)} bps from reference — verify venue before executing.` });
    } else {
      reasons.push({ rule: 'DEPEG_GATE', code: 'PASS_PEG', detail: `Pool within ${Math.abs(deviationBps).toFixed(0)} bps of reference.` });
    }
  } else {
    veto = true;
    reasons.push({ rule: 'DEPEG_GATE', code: 'VETO_NO_REF_DATA', detail: 'Reference or pool price missing — depeg gate inconclusive.' });
  }
  // sibling-venue routing
  let betterVenue = null;
  if (Array.isArray(ctx.siblings) && poolPrice != null) {
    for (const s of ctx.siblings) {
      if (!s || s.mint === input.mint) continue;
      const sp = num(s.priceUsd);
      const sr = num(s.reserveUsd);
      if (!(sp > 0 && refPrice > 0 && sr >= RULES.MIN_POOL_RESERVE_USD && s.volume24hUsd >= RULES.MIN_POOL_VOLUME_24H)
          || Math.abs(bpsDeviation(sp, refPrice)) > RULES.DEPEG_VETO_BPS) continue;
      const cheaper = ((sp - poolPrice) / poolPrice) * 10_000;
      const deeper = reserveUsd == null || sr == null ? false : sr > reserveUsd * 1.2;
      if ((input.side === 'SELL' ? cheaper > 50 : cheaper < -50) || (deeper && Math.abs(cheaper) < 50)) {
        betterVenue = { mint: s.mint, issuer: s.issuer, priceUsd: sp, reserveUsd: sr, spreadBps: -cheaper };
        warn = true;
        reasons.push({ rule: 'DEPEG_GATE', code: 'WARN_BETTER_ISSUER_AVAILABLE',
          detail: `${s.issuer} pool prices $${sp.toFixed(2)} (${Math.abs(cheaper).toFixed(0)} bps ${cheaper > 0 ? 'higher' : 'lower'}${deeper ? ', deeper reserve' : ''}) — compare issuer terms first.` });
        break;
      }
    }
  }

  /* ---- Rule 5: quote freshness & volume gate ---- */
  const vol24 = num(ctx.pool?.volume24hUsd);
  if (!(poolPrice > 0) || vol24 == null) {
    veto = true;
    reasons.push({ rule: 'STALENESS_GATE', code: 'VETO_STALE_OR_DEAD_POOL', detail: 'Price or 24h volume unavailable.' });
  } else if (vol24 != null && vol24 < RULES.MIN_POOL_VOLUME_24H) {
    veto = true;
    reasons.push({ rule: 'STALENESS_GATE', code: 'VETO_STALE_OR_DEAD_POOL',
      detail: `24h pool volume $${vol24.toFixed(0)} below $${RULES.MIN_POOL_VOLUME_24H.toLocaleString()} — no real flow to exit into.` });
  } else {
    reasons.push({ rule: 'STALENESS_GATE', code: 'PASS_LIVE_QUOTE',
      detail: `Reported 24h volume $${Math.round(vol24).toLocaleString()}.` });
  }

  /* ---- Rule 6: catalyst evidence discipline ---- */
  if (ctx.catalyst?.verdict === 'operational_event_observed') {
    reasons.push({ rule: 'CATALYST_DISCIPLINE', code: 'INFO_CATALYST_OBSERVED',
      detail: `${ctx.catalyst.hits.length} verified operational event(s) observed. ${ctx.catalyst.note}` });
  } else {
    reasons.push({ rule: 'CATALYST_DISCIPLINE', code: 'INFO_NO_CATALYST_EDGE',
      detail: ctx.catalyst?.note || 'Insufficient evidence — schedule/weather alone does not confirm a price move.' });
  }

  /* ---- verdict ---- */
  const verdict = veto ? 'HOLD_SHORT_VETO' : warn ? 'CAUTION_REVIEW_ROUTE' : 'CLEARED_TO_EXECUTE';
  return {
    verdict,
    side: input.side || 'BUY',
    assetId: input.assetId,
    mint: input.mint,
    orderUsd,
    maxSlippageBps,
    poolPrice,
    refPrice,
    deviationBps,
    impactBps,
    dexFeeBps,
    totalExecutionCostBps,
    slippageUsd,
    safeOrderUsd,
    betterVenue,
    reasons,
    ts: new Date().toISOString()
  };
}

/* ---------------- paper trades vs do-nothing ---------------- */

function loadPaper() {
  try {
    const raw = JSON.parse(fs.readFileSync(PAPER_FILE, 'utf8'));
    if (Array.isArray(raw.trades)) return raw.trades;
  } catch { /* empty */ }
  return [];
}
function savePaper(trades) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = PAPER_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ trades }, null, 0));
  fs.renameSync(tmp, PAPER_FILE);
}

export function paperLog(entry) {
  const trades = loadPaper();
  trades.push({ seq: trades.length + 1, ...entry });
  savePaper(trades);
  return trades.at(-1);
}

export function paperList() {
  return loadPaper();
}

/**
 * Mark-to-market one paper trade against the live price.
 * BUY:  units = (orderUsd - slippage) / entryPrice; pnl = units*(live-entry)
 * SELL: short-style mark: pnl = orderUsd-equivalent inverse move minus cost
 * HOLD_SHORT decision: pnl = 0 by definition (benchmark parity).
 */
export function markPaperTrade(trade, livePrice) {
  if (trade.side !== 'HOLD_SHORT' && !(livePrice > 0 && trade.entryPrice > 0)) {
    return { ...trade, livePrice: livePrice ?? null, pnlUsd: null, pnlBps: null, benchmarkUsd: 0, edgeUsd: null };
  }
  const costUsd = trade.side === 'HOLD_SHORT' ? 0 : trade.slippageUsd ?? 0;
  let pnlUsd = null;
  if (trade.side === 'BUY') {
    const units = Math.max(0, (trade.orderUsd - costUsd)) / trade.entryPrice;
    pnlUsd = units * (livePrice - trade.entryPrice) - (trade.exitCostUsd ?? 0);
  } else if (trade.side === 'SELL') {
    const units = trade.orderUsd / trade.entryPrice;
    pnlUsd = units * (trade.entryPrice - livePrice);
  } else {
    pnlUsd = 0;
  }
  const benchmarkUsd = 0;                       // doing nothing costs nothing, earns nothing
  const edgeUsd = pnlUsd - costUsd - benchmarkUsd;
  return {
    ...trade,
    livePrice,
    pnlUsd: Math.round(pnlUsd * 100) / 100,
    pnlBps: trade.orderUsd ? Math.round((pnlUsd / trade.orderUsd) * 1e6) / 100 : null,
    benchmarkUsd,
    edgeUsd: Math.round(edgeUsd * 100) / 100
  };
}
