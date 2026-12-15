/*
 * arbiter.test.mjs - unit tests for the 6-rule Hold-Short arbiter,
 * SHA-256 black-box tamper evidence and Do-Nothing benchmark math.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
const DATA_DIR = process.env.HOLDSHORT_DATA = fs.mkdtempSync(path.join(tmpdir(), 'hs-test-'));
test.after(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));
const { evaluateTrade, verifyBlackboxChain, blackboxAppend, markPaperTrade, RULES } = await import('../server/arbiter.mjs');
const BB = path.join(DATA_DIR, 'blackbox.json');

const VERIFIED = [
  { mint: 'Xs3oZwbHvqis4NYcf4YKWmEia2eC84wSiVrcYcTqpH8', issuer: 'xStocks', symbol: 'spcxx' },
  { mint: 'wzAyQTorWyoVXuJKj2x8EqKEGJpS13z6EWE9z5Aondo', issuer: 'Ondo Finance', symbol: 'spcxon' },
  { mint: 'SPCXxcqXj6e5dJDVNovHN8744zkbhM2bYudU45BimGb', issuer: 'Backpack Securities', symbol: 'spcx' }
];

function ctx(overrides = {}) {
  return {
    verifiedMints: VERIFIED,
    refPrice: 147.88,
    pool: { address: 'pool1', name: 'SPCXx / USDC', dex: 'raydium-clmm', priceUsd: 147.11, reserveUsd: 1_746_255, volume24hUsd: 8_005_736 },
    siblings: [
      { mint: 'wzAyQTorWyoVXuJKj2x8EqKEGJpS13z6EWE9z5Aondo', issuer: 'Ondo Finance', priceUsd: 146.19, reserveUsd: 900_000, volume24hUsd: 50_000 }
    ],
    mintAudit: { verifiedOnChain: true, isToken2022: true, freezeAuthority: 'SomeAuth111111111111111111111111111111', mintAuthority: null },
    catalyst: { verdict: 'insufficient_evidence', note: 'Insufficient evidence — schedule/weather alone does not confirm a price move.', hits: [] },
    ...overrides
  };
}

test('rule1: verified mint passes with regulated-issuer info', () => {
  const v = evaluateTrade({ assetId: 'spacex', mint: VERIFIED[0].mint, side: 'BUY', orderUsd: 2500 }, ctx());
  const r1 = v.reasons.filter(r => r.rule === 'MINT_AUDIT').map(r => r.code);
  assert.ok(r1.includes('PASS_VERIFIED_MINT'));
  assert.ok(r1.includes('INFO_REGULATED_ISSUER'));
});

test('rule1: fake BAONK lookalike mint is vetoed', () => {
  const v = evaluateTrade({ assetId: 'boeing', mint: 'BAONKfakeScamMint11111111111111111111111', side: 'BUY', orderUsd: 500 }, ctx());
  assert.equal(v.verdict, 'HOLD_SHORT_VETO');
  assert.ok(v.reasons.some(r => r.code === 'VETO_UNVERIFIED_MINT'));
});

test('rule2: order above 5% of pool reserve vetoes thin liquidity', () => {
  const v = evaluateTrade({ assetId: 'spacex', mint: VERIFIED[0].mint, side: 'BUY', orderUsd: 100_000 },
    ctx({ pool: { priceUsd: 147.11, reserveUsd: 1_000_000, volume24hUsd: 5_000_000, dex: 'raydium-clmm' } }));
  assert.ok(v.reasons.some(r => r.code === 'VETO_THIN_LIQUIDITY'));
  assert.equal(v.verdict, 'HOLD_SHORT_VETO');
});

test('rule2: reserve under $25k absolute floor vetoes', () => {
  const v = evaluateTrade({ assetId: 'spacex', mint: VERIFIED[0].mint, side: 'BUY', orderUsd: 100 },
    ctx({ pool: { priceUsd: 147.11, reserveUsd: 9_000, volume24hUsd: 5_000_000, dex: 'raydium-clmm' } }));
  assert.ok(v.reasons.some(r => r.code === 'VETO_THIN_LIQUIDITY'));
});

test('rule3: balanced pool approximation impact math + safe clip size', () => {
  const v = evaluateTrade({ assetId: 'spacex', mint: VERIFIED[0].mint, side: 'BUY', orderUsd: 150_000 }, ctx());
  assert.ok(v.reasons.some(r => r.code === 'VETO_SLIPPAGE_EXCEEDED'));
  const expected = (150_000 / (1_746_255 / 2 + 150_000)) * 10_000;
  assert.ok(Math.abs(v.impactBps - expected) < 0.5);
  const expectedSafe = 1_746_255 / 2 * 0.0075 / (1 - 0.0075);
  assert.ok(Math.abs(v.safeOrderUsd - expectedSafe) < 1);
  // a $2.5k safe clip passes
  const v2 = evaluateTrade({ assetId: 'spacex', mint: VERIFIED[0].mint, side: 'BUY', orderUsd: 2500 },
    ctx({ siblings: [], pool: { priceUsd: 147.80, reserveUsd: 1_746_255, volume24hUsd: 8_005_736, dex: 'raydium-clmm' } }));
  assert.ok(v2.reasons.some(r => r.code === 'PASS_SLIPPAGE'));
  assert.equal(v2.verdict, 'CLEARED_TO_EXECUTE');
});

test('rule4: 64%-style depeg vetoes (RKLBon $21.53 vs $59.91)', () => {
  const v = evaluateTrade({ assetId: 'rocket-lab', mint: VERIFIED[0].mint, side: 'BUY', orderUsd: 1000 },
    ctx({ refPrice: 59.91, pool: { priceUsd: 21.53, reserveUsd: 500_000, volume24hUsd: 1_000_000, dex: 'orca' } }));
  assert.ok(v.reasons.some(r => r.code === 'VETO_POOL_DEPEG'));
  assert.equal(v.verdict, 'HOLD_SHORT_VETO');
});

test('rule4: cheaper sibling venue triggers better-issuer warning', () => {
  const v = evaluateTrade({ assetId: 'spacex', mint: VERIFIED[0].mint, side: 'BUY', orderUsd: 2500 },
    ctx({ pool: { priceUsd: 148.00, reserveUsd: 1_746_255, volume24hUsd: 8_000_000, dex: 'raydium-clmm' },
          siblings: [{ mint: 'othermint', issuer: 'Ondo Finance', priceUsd: 146.00, reserveUsd: 1_000_000, volume24hUsd: 100_000 }] }));
  assert.ok(v.reasons.some(r => r.code === 'WARN_BETTER_ISSUER_AVAILABLE'));
  assert.equal(v.verdict, 'CAUTION_REVIEW_ROUTE');
  assert.equal(v.betterVenue.issuer, 'Ondo Finance');
});

test('rule5: dead pool with <$1k 24h volume vetoes', () => {
  const v = evaluateTrade({ assetId: 'spacex', mint: VERIFIED[0].mint, side: 'BUY', orderUsd: 500 },
    ctx({ pool: { priceUsd: 147.11, reserveUsd: 1_746_255, volume24hUsd: 0, dex: 'raydium-clmm' } }));
  assert.ok(v.reasons.some(r => r.code === 'VETO_STALE_OR_DEAD_POOL'));
});

test('rule5: null pool price vetoes as stale/dead', () => {
  const v = evaluateTrade({ assetId: 'spacex', mint: VERIFIED[0].mint, side: 'BUY', orderUsd: 500 },
    ctx({ pool: { priceUsd: null, reserveUsd: 1_000_000, volume24hUsd: 1_000_000 } }));
  assert.ok(v.reasons.some(r => r.code === 'VETO_STALE_OR_DEAD_POOL'));
});

test('rule6: no catalyst means explicit insufficient-evidence discipline', () => {
  const v = evaluateTrade({ assetId: 'spacex', mint: VERIFIED[0].mint, side: 'BUY', orderUsd: 2500 }, ctx());
  assert.ok(v.reasons.some(r => r.rule === 'CATALYST_DISCIPLINE' && r.code === 'INFO_NO_CATALYST_EDGE'));
});

test('determinism: same inputs give byte-identical verdict structure', () => {
  const a = evaluateTrade({ assetId: 'spacex', mint: VERIFIED[0].mint, side: 'BUY', orderUsd: 2500 }, ctx());
  const b = evaluateTrade({ assetId: 'spacex', mint: VERIFIED[0].mint, side: 'BUY', orderUsd: 2500 }, ctx());
  assert.deepEqual({ ...a, ts: 0 }, { ...b, ts: 0 });
});

test('blackbox: append + verify chain intact', () => {
  // reset chain file for a deterministic test
  if (fs.existsSync(BB)) fs.unlinkSync(BB);
  blackboxAppend({ assetId: 'spacex', mint: 'm1', side: 'BUY', orderUsd: 100, verdict: 'CLEARED_TO_EXECUTE', reasons: ['PASS'], poolPrice: 1, refPrice: 1, impactBps: 1 });
  blackboxAppend({ assetId: 'spacex', mint: 'm1', side: 'BUY', orderUsd: 200, verdict: 'HOLD_SHORT_VETO', reasons: ['VETO'], poolPrice: 1, refPrice: 1, impactBps: 2 });
  const chain = verifyBlackboxChain();
  assert.equal(chain.intact, true);
  assert.equal(chain.count, 2);
  assert.match(chain.headHash, /^[0-9a-f]{64}$/);
});

test('blackbox: single-bit tamper breaks verification', () => {
  const raw = JSON.parse(fs.readFileSync(BB, 'utf8'));
  raw.entries[0].orderUsd = 101; // tamper!
  fs.writeFileSync(BB, JSON.stringify(raw));
  const chain = verifyBlackboxChain();
  assert.equal(chain.intact, false);
  assert.equal(chain.corruptedAt, 1);
  // restore a clean chain for downstream consumers
  fs.unlinkSync(BB);
});

test('benchmark: BUY paper trade marks net PnL vs do-nothing', () => {
  const trade = { side: 'BUY', orderUsd: 10_000, entryPrice: 100, slippageUsd: 50 };
  const up = markPaperTrade(trade, 110);
  // units = (10000-50)/100 = 99.5; pnl = 99.5 * 10 = 995
  assert.equal(up.pnlUsd, 995);
  assert.equal(up.benchmarkUsd, 0);
  // edge vs doing nothing accounts for the entry cost
  assert.equal(up.edgeUsd, 995 - 50);
  const down = markPaperTrade(trade, 95);
  assert.equal(down.pnlUsd, 99.5 * -5);
  assert.ok(down.edgeUsd < 0);
});

test('benchmark: SELL side profits when price falls', () => {
  const t = markPaperTrade({ side: 'SELL', orderUsd: 10_000, entryPrice: 100, slippageUsd: 30 }, 90);
  assert.ok(t.pnlUsd > 0);
});

test('benchmark: HOLD_SHORT decision is zero-pnl by definition', () => {
  const t = markPaperTrade({ side: 'HOLD_SHORT', orderUsd: 10_000, entryPrice: 100, slippageUsd: 0 }, 140);
  assert.equal(t.pnlUsd, 0);
});

test('constants: documented thresholds unchanged', () => {
  assert.equal(RULES.DEPEG_VETO_BPS, 250);
  assert.equal(RULES.MIN_POOL_RESERVE_USD, 25_000);
  assert.equal(RULES.MIN_POOL_VOLUME_24H, 1_000);
});

for (const [field,patch] of Object.entries({
  audit:{mintAudit:null}, reference:{refPrice:null}, reserve:{pool:{...ctx().pool,reserveUsd:null}},
  volume:{pool:{...ctx().pool,volume24hUsd:null}}, price:{pool:{...ctx().pool,priceUsd:0}}
})) test('missing or invalid ' + field + ' blocks clearance', () => {
  const v=evaluateTrade({mint:VERIFIED[0].mint,orderUsd:500},ctx(patch));
  assert.equal(v.verdict,'HOLD_SHORT_VETO');
});
test('do nothing never pays estimated fees, even without quotes', () => {
  assert.equal(markPaperTrade({side:'HOLD_SHORT',slippageUsd:100},null).edgeUsd,0);
});
test('invalid size and unsafe alternative issuer', () => {
  const input={mint:VERIFIED[0].mint,orderUsd:-1};
  assert.equal(evaluateTrade(input,ctx()).verdict,'HOLD_SHORT_VETO');
  const v=evaluateTrade({...input,orderUsd:500},ctx({siblings:[{mint:'other',priceUsd:24,reserveUsd:1e6,volume24hUsd:10000}]}));
  assert.equal(v.betterVenue,null);
});
test('malformed ledger cannot silently restart', () => {
  fs.writeFileSync(BB,'{');
  assert.equal(verifyBlackboxChain().intact,false);
  assert.throws(()=>blackboxAppend({}));
});
