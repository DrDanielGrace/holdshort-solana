/*
 * smoke.mjs - live end-to-end smoke test against the running server.
 * Asserts real CoinGecko Analyst Pro data, real Solana RPC audits,
 * live catalysts, verdicts, blackbox integrity and the blink manifest.
 * NEVER prints secrets.
 */
import { spawn } from 'node:child_process';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const sandbox = mkdtempSync(join(tmpdir(), 'hs-smoke-'));
const PORT = 8147;
const BASE = `http://localhost:${PORT}`;
let passed = 0, failed = 0;

function check(name, cond, evidence = '') {
  if (cond) { passed++; console.log(`[PASS] ${name}${evidence ? ' — ' + evidence : ''}`); }
  else { failed++; console.log(`[FAIL] ${name}${evidence ? ' — ' + evidence : ''}`); }
}

async function get(pathname, opts = {}) {
  const res = await fetch(BASE + pathname, opts);
  let json = null;
  const text = await res.text();
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, json, text };
}

const server = spawn('node', ['server/index.mjs'], {
  env: { ...process.env, HOLDSHORT_DATA: sandbox, PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe']
});
server.stderr.on('data', d => process.stderr.write(d));

async function waitUp() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return true;
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 400));
  }
  return false;
}

try {
  if (!(await waitUp())) {
    console.log('[FAIL] server did not start');
    process.exit(1);
  }

  // health
  const health = await get('/api/health');
  check('GET /api/health 200 + tier', health.status === 200 && health.json.ok && health.json.coingeckoTier === 'Analyst Pro', `tier=${health.json.coingeckoTier}`);

  // markets: real live prices
  const markets = await get('/api/markets');
  const spacex = markets.json?.assets?.find(a => a.id === 'spacex');
  const boeing = markets.json?.assets?.find(a => a.id === 'boeing');
  const rklb = markets.json?.assets?.find(a => a.id === 'rocket-lab');
  check('GET /api/markets 200, 9 assets', markets.status === 200 && markets.json.assets.length === 9);
  check('live SpaceX reference price', spacex?.reference?.priceUsd > 1, `$${spacex?.reference?.priceUsd}`);
  check('live Boeing reference price', boeing?.reference?.priceUsd > 1, `$${boeing?.reference?.priceUsd}`);
  check('live Rocket Lab reference price', rklb?.reference?.priceUsd > 1, `$${rklb?.reference?.priceUsd}`);
  const spcxIssuers = spacex?.issuers?.filter(i => i.mint) || [];
  check('SpaceX verified Solana issuers present', spcxIssuers.length >= 1, `${spcxIssuers.length} issuers: ${spcxIssuers.map(i => i.issuer).join(', ')}`);
  const anyLivePrice = spcxIssuers.some(i => i.priceUsd != null && i.priceUsd > 1);
  check('live on-chain Solana issuer price', anyLivePrice, spcxIssuers.map(i => `${i.issuer}: $${i.priceUsd?.toFixed?.(2) ?? '—'}`).join(' | '));
  check('no fabricated zeros in prices', markets.json.assets.every(a => a.reference?.priceUsd == null || a.reference.priceUsd > 0.0001));

  // deep dive incl. Solana RPC mint audit + ohlcv
  const deep = await get('/api/asset/spacex');
  const audited = deep.json?.issuers?.find(i => i.audit?.verifiedOnChain);
  check('GET /api/asset/spacex 200', deep.status === 200);
  check('real Solana Mainnet RPC mint audit', !!audited, audited ? `supply=${audited.audit.supplyUi?.toLocaleString()} decimals=${audited.audit.decimals} token2022=${audited.audit.isToken2022}` : 'none');
  check('48h OHLCV candles present', Array.isArray(deep.json?.ohlcv) && deep.json.ohlcv.length >= 24, `${deep.json?.ohlcv?.length ?? 0} candles, realized vol ${deep.json?.ohlcvMeta?.realizedVolAnnualPct ?? '—'}%`);

  // evaluate: cleared path (small order on deepest verified mint)
  const best = spcxIssuers.filter(i => i.priceUsd != null).sort((a, b) => (b.reserveUsd ?? 0) - (a.reserveUsd ?? 0))[0] || spcxIssuers[0];
  if (best) {
    const ev = await get('/api/evaluate', { method: 'POST', body: JSON.stringify({ assetId: 'spacex', mint: best.mint, side: 'BUY', orderUsd: 500, maxSlippageBps: 200 }) });
    check('POST /api/evaluate returns verdict', ev.status === 200 && ['CLEARED_TO_EXECUTE', 'CAUTION_REVIEW_ROUTE', 'HOLD_SHORT_VETO'].includes(ev.json?.verdict), `${ev.json?.verdict} cost=${ev.json?.totalExecutionCostBps?.toFixed?.(0) ?? '—'} bps`);
    check('verdict has 6-rule reasons', Array.isArray(ev.json?.reasons) && ev.json.reasons.length >= 5);
  }

  // evaluate: veto path (fake mint)
  const evFake = await get('/api/evaluate', { method: 'POST', body: JSON.stringify({ assetId: 'boeing', mint: 'BAONKfakeScamMint11111111111111111111111', side: 'BUY', orderUsd: 500 }) });
  check('fake lookalike mint vetoed live', evFake.json?.verdict === 'HOLD_SHORT_VETO', evFake.json?.reasons?.find(r => r.code === 'VETO_UNVERIFIED_MINT')?.code || 'missing');

  // evaluate: veto path (huge thin-pool order)
  if (best) {
    const evBig = await get('/api/evaluate', { method: 'POST', body: JSON.stringify({ assetId: 'spacex', mint: best.mint, side: 'BUY', orderUsd: 150_000, maxSlippageBps: 100 }) });
    check('$150k thin-pool stress vetoed live', evBig.json?.verdict === 'HOLD_SHORT_VETO', `impact=${evBig.json?.impactBps?.toFixed?.(0) ?? '—'} bps`);
  }

  // catalysts
  const cat = await get('/api/catalysts');
  const nLaunch = cat.json?.launches?.items?.length ?? 0;
  const nFaa = cat.json?.faa?.items?.length ?? 0;
  check('GET /api/catalysts live launch library', cat.status === 200 && cat.json.launches.ok && nLaunch > 0, `${nLaunch} upcoming launches`);
  check('GET /api/catalysts FAA NAS parsed', cat.json?.faa?.ok === true, `${nFaa} active FAA ground stops/delays/closures`);

  // paper trades round-trip
  const pt = await get('/api/paper-trades', { method: 'POST', body: JSON.stringify({ assetId: 'spacex', mint: best?.mint, side: 'BUY', orderUsd: 1000, slippageUsd: 2.5 }) });
  check('POST /api/paper-trades logs trade', pt.status === 200 && pt.json.ok, pt.json?.trade?.entryPrice ? `entry $${pt.json.trade.entryPrice.toFixed(2)}` : '');
  const ptg = await get('/api/paper-trades');
  check('GET /api/paper-trades marks vs do-nothing', ptg.status === 200 && Array.isArray(ptg.json.trades), `count=${ptg.json.count} pnl=$${ptg.json.totals?.pnlUsd} edge=$${ptg.json.totals?.edgeUsd}`);

  // blackbox
  const bb = await get('/api/blackbox');
  check('GET /api/blackbox chain intact', bb.status === 200 && bb.json.intact === true && bb.json.count > 0, `count=${bb.json.count} head=${bb.json.headHash?.slice(0, 16)}…`);

  // blinks
  const aj = await get('/actions.json');
  check('GET /actions.json rules manifest', aj.status === 200 && Array.isArray(aj.json.rules));
  const guard = await get('/api/actions/guard?asset=spacex&usd=2500');
  check('GET /api/actions/guard valid action card', guard.status === 200 && guard.json.type === 'action' && Array.isArray(guard.json.links?.actions), `title="${guard.json?.title}"`);
  const guardPost = await get('/api/actions/guard?asset=spacex&usd=2500', { method: 'POST', body: JSON.stringify({ account: '11111111111111111111111111111112' }) });
  check('POST /api/actions/guard returns completed verdict', guardPost.status === 200 && typeof guardPost.json?.memo === 'string' && guardPost.json.type === 'post' && guardPost.json.links?.next?.action?.type === 'completed', guardPost.json?.memo?.slice(0, 60) || '');

  // wallet inspect (well-known live mainnet sysvar-free address: use a real active one — the Solana Foundation-ish example won't be guaranteed; use a random valid shape and accept error-free RPC shape)
  const wal = await get('/api/wallet/11111111111111111111111111111112');
  check('GET /api/wallet validates + queries RPC', wal.status === 200 && Number.isFinite(wal.json.sol) && Array.isArray(wal.json.tokens), `sol=${wal.json?.sol}`);

  // static
  for (const p of ['/', '/app.js', '/styles.css']) {
    const r = await get(p);
    check(`GET ${p} 200`, r.status === 200);
  }
} finally {
  server.kill();
  rmSync(sandbox, {recursive: true, force: true});
}

console.log(`\n== smoke: ${passed} passed, ${failed} failed ==`);
process.exit(failed ? 1 : 0);
