/* HoldShort Solana, Midnight Flight Deck client logic.
 * All fetches use relative ./api paths so the app works identically at
 * http://localhost:8094/ and under a proxied /holdshort-sol/ subpath. */

'use strict';

/* ---------------- formatting helpers: zero NaN/undefined on screen ---------------- */
const $ = id => document.getElementById(id);
const nf2 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function fmtUsd(x, digits = 2) {
  if (x == null || !Number.isFinite(Number(x))) return '-';
  const n = Number(x);
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs > 0 && abs < 0.01) return n < 0 ? '-<$0.01' : '<$0.01';
  if (abs && abs < 1) digits = 2;
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e5) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
  if (abs >= 1000) return `${sign}$${nf2.format(abs)}`;
  return `${sign}$${abs.toFixed(digits)}`;
}
function fmtNum(x, digits = 2) {
  if (x == null || !Number.isFinite(Number(x))) return '-';
  return Number(x).toLocaleString('en-US', { maximumFractionDigits: digits });
}
function fmtBps(x) {
  if (x == null || !Number.isFinite(Number(x))) return '-';
  const n = Number(x);
  return `${n >= 0 ? '+' : ''}${Math.round(n)} bps`;
}
function fmtPct(x) {
  if (x == null || !Number.isFinite(Number(x))) return '-';
  const n = Number(x);
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
}
function shortMint(m) { return m ? `${m.slice(0, 6)}…${m.slice(-4)}` : '-'; }
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function clsPct(x) { return x == null ? '' : Number(x) >= 0 ? 'up' : 'dn'; }

async function api(path, opts) {
  const res = await fetch(`./api/${path}`, opts);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

/* ---------------- asset response cache (45s) ---------------- */
const assetCache = new Map();

/* ---------------- global state ---------------- */
const state = {
  markets: null,
  assetId: 'spacex',
  deep: null,
  selectedMint: null,
  side: 'BUY',
  orderUsd: 2500,
  maxSlippageBps: 100,
  verdict: null,
  audio: false,
  wallet: null
};


/* ---------------- light/dark theme ---------------- */
function themeIsLight() { return document.documentElement.dataset.theme === 'light'; }
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem('hss_theme', t);
  $('themeBtn').textContent = t === 'light' ? 'Dark mode' : 'Light mode';
  drawChart();
}
(function initTheme() {
  const q = new URLSearchParams(location.search).get('theme');
  const t = q === 'light' || q === 'dark' ? q : (localStorage.getItem('hss_theme') || 'dark');
  document.documentElement.dataset.theme = t;
})();

/* ---------------- RAAS audio ---------------- */
function speak(text) {
  if (!state.audio || !window.speechSynthesis) return;
  const u = new SpeechSynthesisUtterance(text);
  u.rate = 1.1; u.pitch = 0.9;
  speechSynthesis.cancel(); speechSynthesis.speak(u);
}
$('audioBtn').onclick = () => {
  state.audio = !state.audio;
  $('audioBtn').textContent = state.audio ? 'Audio on' : 'Audio off';
  $('audioBtn').classList.toggle('active', state.audio);
  if (state.audio) speak('Hold short advisory system active');
};
$('themeBtn').textContent = themeIsLight() ? 'Dark mode' : 'Light mode';
$('themeBtn').onclick = () => applyTheme(themeIsLight() ? 'dark' : 'light');

/* ---------------- watchlist ---------------- */
function renderWatchlist() {
  const m = state.markets;
  if (!m) return;
  $('tierTag').textContent = `${m.assets.length} stocks`;
  const groups = {};
  for (const a of m.assets) (groups[a.group] ||= []).push(a);
  let html = '';
  for (const g of m.groups) {
    if (!groups[g]) continue;
    html += `<div class="group-label">${esc(g)}</div>`;
    for (const a of groups[g]) {
      const p = a.reference?.priceUsd;
      const chg = a.reference?.change24hPct;
      const spread = a.crossIssuerSpreadBps;
      html += `<div role="button" tabindex="0" title="${esc(a.name)}" class="wl-row ${a.id === state.assetId ? 'active' : ''}" data-asset="${a.id}">
        <span class="wl-sym">${esc(a.symbol)}</span>
        <span class="wl-mid">
          <div class="wl-price num">${p != null ? fmtUsd(p) : '-'}</div>
          <div class="wl-issuers">${a.issuerCount} issuer${a.issuerCount === 1 ? '' : 's'}</div>
        </span>
        <span style="text-align:right">
          <div class="wl-chg num ${clsPct(chg)}">${fmtPct(chg)}</div>
          ${spread != null ? `<span class="wl-spread ${spread < 30 ? 'cool' : ''} num">${Math.round(spread)}bp</span>` : ''}
        </span>
      </div>`;
    }
  }
  $('watchlist').innerHTML = html;
  document.querySelectorAll('.wl-row').forEach(el => {
    el.onclick = () => {
      selectAsset(el.dataset.asset);
      if (innerWidth <= 1020) $('chartTitle').scrollIntoView();
    };
  });
}

/* ---------------- trap banner ---------------- */
function renderAlerts() {
  const alerts = state.markets?.alerts || [];
  if (!alerts.length) {
    $('alerts').innerHTML = '<span class="trap-alert" style="color:var(--dim)">No current spread alerts · check feed availability</span>';
    return;
  }
  $('alerts').innerHTML = alerts.slice(0, 1).map(a =>
    `<span class="trap-alert ${a.severity === 'critical' ? 'critical' : ''} num">${esc(a.msg)}</span>`).join('');
}

/* ---------------- retina OHLCV chart with crosshair ---------------- */
const chart = $('chart');
const cctx = chart.getContext('2d');
let hoverIdx = null;

function fitCanvas(c) {
  const box = c.parentElement || c;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(200, Math.round(box.clientWidth * dpr));
  const h = Math.max(100, Math.round(box.clientHeight * dpr));
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  return dpr;
}

function drawChart() {
  const dpr = fitCanvas(chart);
  const W = chart.width, H = chart.height;
  const candles = state.deep?.ohlcv;
  const light = themeIsLight();
  const PAL = light ? {
    grid: 'rgba(148,163,184,.4)', axis: '#334155', up: '#047857', dn: '#B91C1C',
    volUp: 'rgba(5,150,105,.35)', volDn: 'rgba(220,38,38,.35)', cross: 'rgba(15,23,42,.35)',
    ttBg: 'rgba(255,255,255,.97)', ttEdge: '#CBD5E1', ttText: '#0F172A', lastBg: '#FFFFFF', lastFg: '#0F172A'
  } : {
    grid: 'rgba(29,47,79,.5)', axis: '#91a7c4', up: '#25d8a1', dn: '#ff6278',
    volUp: 'rgba(16,185,129,.35)', volDn: 'rgba(239,68,68,.35)', cross: 'rgba(215,227,244,.35)',
    ttBg: 'rgba(6,10,18,.96)', ttEdge: '#1D2F4F', ttText: '#D7E3F4', lastBg: '#06111b', lastFg: '#06111b'
  };
  cctx.clearRect(0, 0, W, H);
  if (!candles || !candles.length) return;

  const padL = 10 * dpr, padR = 64 * dpr, padT = 18 * dpr, padB = 32 * dpr;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const volH = plotH * 0.18;
  const priceH = plotH - volH - 6 * dpr;

  const hi = Math.max(...candles.map(c => c.high));
  const lo = Math.min(...candles.map(c => c.low));
  const span = hi - lo || 1;
  const maxVol = Math.max(...candles.map(c => c.volume || 0)) || 1;
  const x = i => padL + (i + 0.5) / candles.length * plotW;
  const y = p => padT + (1 - (p - lo) / span) * priceH;
  const bw = Math.max(1.5 * dpr, plotW / candles.length * 0.55);

  /* grid lines */
  cctx.strokeStyle = PAL.grid;
  cctx.lineWidth = dpr * 0.5;
  cctx.font = `${10.5 * dpr}px ui-monospace,monospace`;
  cctx.fillStyle = PAL.axis;
  cctx.textAlign = 'left';
  for (let g = 0; g <= 4; g++) {
    const p = lo + span * g / 4;
    const yy = y(p);
    cctx.beginPath(); cctx.moveTo(padL, yy); cctx.lineTo(W - padR, yy); cctx.stroke();
    if (Math.abs(yy-y(candles.at(-1).close)) > 15*dpr) cctx.fillText(`$${p.toFixed(2)}`, W - padR + 6 * dpr, yy + 3 * dpr);
  }

  /* volume bars */
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const up = c.close >= c.open;
    cctx.fillStyle = up ? PAL.volUp : PAL.volDn;
    const vh = (c.volume || 0) / maxVol * volH;
    cctx.fillRect(x(i) - bw / 2, padT + priceH + 6 * dpr + (volH - vh), bw, vh);
  }

  /* candles */
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const up = c.close >= c.open;
    const col = up ? PAL.up : PAL.dn;
    cctx.strokeStyle = col; cctx.fillStyle = col;
    cctx.lineWidth = Math.max(1, dpr * 0.8);
    cctx.beginPath(); cctx.moveTo(x(i), y(c.high)); cctx.lineTo(x(i), y(c.low)); cctx.stroke();
    const bodyT = y(Math.max(c.open, c.close));
    const bodyH = Math.max(dpr, Math.abs(y(c.open) - y(c.close)));
    cctx.fillRect(x(i) - bw / 2, bodyT, bw, bodyH);
  }

  const last = candles.at(-1);
  const lastY = y(last.close);
  cctx.setLineDash([3*dpr,4*dpr]);
  cctx.fillStyle = cctx.strokeStyle = last.close >= last.open ? PAL.up : PAL.dn;
  cctx.beginPath(); cctx.moveTo(padL,lastY); cctx.lineTo(W-padR,lastY); cctx.stroke();
  cctx.setLineDash([]);
  cctx.fillRect(W-padR,lastY-9*dpr,padR,18*dpr);
  cctx.fillStyle=PAL.lastFg;
  cctx.fillText(fmtUsd(last.close),W-padR+6*dpr,lastY+4*dpr);

  /* time axis (every 12h) */
  cctx.fillStyle = PAL.axis;
  cctx.textAlign = 'center';
  for (let i = 0; i < candles.length; i += Math.max(1, Math.ceil(candles.length / (plotW/dpr > 450 ? 5 : 3)))) {
    const d = new Date(candles[i].ts * 1000);
    cctx.fillText(plotW/dpr < 450 ? d.toISOString().slice(8,13).replace('T',' · ')+'h' : `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${String(d.getUTCHours()).padStart(2, '0')}:00`, Math.max(x(i),42*dpr), H - 10*dpr);
  }

  /* crosshair + tooltip */
  if (hoverIdx != null && hoverIdx >= 0 && hoverIdx < candles.length) {
    const c = candles[hoverIdx];
    const xx = x(hoverIdx);
    cctx.strokeStyle = PAL.cross;
    cctx.setLineDash([3 * dpr, 3 * dpr]);
    cctx.beginPath(); cctx.moveTo(xx, padT); cctx.lineTo(xx, padT + priceH + volH + 6 * dpr); cctx.moveTo(padL,y(c.close)); cctx.lineTo(W-padR,y(c.close)); cctx.stroke();
    cctx.setLineDash([]);

    const d = new Date(c.ts * 1000);
    const lines = [
      `${d.toISOString().slice(5,16).replace('T',' ')} UTC`,
      `O $${c.open.toFixed(2)}   H $${c.high.toFixed(2)}`,
      `L $${c.low.toFixed(2)}   C $${c.close.toFixed(2)}`,
      `Vol ${fmtUsd(c.volume, 0)}`
    ];
    const tw = 164 * dpr, th = (lines.length * 14 + 10) * dpr;
    let tx = xx + 10 * dpr;
    if (tx + tw > W - padR) tx = xx - tw - 10 * dpr;
    tx = Math.max(0,tx);
    chart.setAttribute('aria-label',lines.join(' '));
    cctx.fillStyle = PAL.ttBg;
    cctx.strokeStyle = PAL.ttEdge;
    cctx.lineWidth = dpr;
    cctx.beginPath(); cctx.roundRect(tx, padT + 8 * dpr, tw, th, 6 * dpr); cctx.fill(); cctx.stroke();
    cctx.fillStyle = PAL.ttText;
    cctx.textAlign = 'left';
    cctx.font = `${10 * dpr}px ui-monospace,monospace`;
    lines.forEach((l, k) => cctx.fillText(l, tx + 8 * dpr, padT + 8 * dpr + (k * 14 + 14) * dpr));
  }
}

chart.onkeydown = e => {
  if (!state.deep?.ohlcv?.length || !['ArrowLeft','ArrowRight'].includes(e.key)) return;
  e.preventDefault();
  hoverIdx = Math.max(0,Math.min(state.deep.ohlcv.length-1,(hoverIdx ?? 0)+(e.key==='ArrowLeft'?-1:1)));
  drawChart();
};
chart.addEventListener('pointermove', ev => {
  const candles = state.deep?.ohlcv;
  if (!candles?.length) return;
  const r = chart.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const padL = 10 * dpr, padR = 64 * dpr;
  const plotW = chart.width - padL - padR;
  const mx = (ev.clientX - r.left) * dpr;
  const idx = Math.floor((mx - padL) / plotW * candles.length);
  hoverIdx = Math.max(0, Math.min(candles.length - 1, idx));
  drawChart();
});
chart.addEventListener('pointerleave', () => { hoverIdx = null; drawChart(); });
addEventListener('resize', drawChart);

/* ---------------- asset deep dive ---------------- */
let revision = 0;
let request = 0;
function reset() {
  revision++;
  state.verdict = null;
  $('logPaper').disabled = $('openJupiter').disabled = true;
  $('rulesList').innerHTML = $('metrics').innerHTML = '';
  $('runEval').disabled = !state.selectedMint;
  $('copyBlink').disabled = !state.selectedMint || state.side !== 'BUY' || !state.deep?.issuers.some(i => i.mint === state.selectedMint);
  const issuer = state.deep?.issuers.find(i => i.mint === state.selectedMint);
  const name = issuer?.issuer ?? (state.selectedMint ? 'BAONK · simulated' : '-');
  $('logPaper').textContent = 'Log paper trade';
  $('route').textContent = [state.deep?.asset.symbol, name, shortMint(state.selectedMint)].filter(Boolean).join('  /  ');
  setPfd('idle', 'Ready to check', 'Choose a size or try a preset above');
}
async function selectAsset(id) {
  const token = ++request;
  state.selectedMint = null;
  reset();
  $('quote').innerHTML = '';
  $('chartSrc').textContent = '';
  $('chartTitle').textContent = 'Loading market…';
  hoverIdx = null;
  state.assetId = id;
  state.deep = null;
  state.verdict = null;
  renderWatchlist();
  $('chartEmpty').style.display = 'none';
  $('chartMeta').innerHTML = '';
  $('issuerGrid').innerHTML = '<div class="skeleton" style="height:120px"></div>';
  $('rulesList').innerHTML = '';
  setPfd('idle', 'STANDBY, CONFIGURE ORDER', '');
  drawChart();

  const hit = assetCache.get(id);
  let deep = hit && Date.now() - hit.at < 45_000 ? hit.data : null;
  if (!deep) {
    deep = await api(`asset/${id}`).catch(() => null);
    if (deep && !deep.error) assetCache.set(id, { at: Date.now(), data: deep });
  }
  if (token !== request) return;
  if (!deep || deep.error) {
    $('issuerGrid').textContent = 'Select the asset again to retry.';
    $('chartTitle').textContent = 'Market unavailable';
    chart.style.display = 'none';
    $('chartEmpty').textContent = 'asset data temporarily unavailable, CoinGecko upstream did not respond';
    $('chartEmpty').style.display = 'flex';
    return;
  }
  applyDeepData(deep);
  /* auto-run the standing pre-trade check so the panel is live immediately */
  if (state.selectedMint) runEvaluation();
  return true;
}

function applyDeepData(deep) {
  state.deep = deep;

  /* pick default mint: deepest pool */
  const best = deep.issuers
    .filter(i => i.topPool?.priceUsd > 0 && i.topPool.volume24hUsd >= 1000)
    .sort((a, b) => (b.topPool.reserveUsd ?? 0) - (a.topPool.reserveUsd ?? 0))[0];
  state.selectedMint = best?.mint || deep.issuers[0]?.mint || null;

  renderChartSection();
  renderIssuerMatrix();
  reset();
}

function renderChartSection() {
  const deep = state.deep;
  const meta = deep.ohlcvMeta;
  $('chartTitle').textContent = `${deep.asset.name} · ${deep.asset.symbol}`;
  $('quote').innerHTML = `<strong>${fmtUsd(deep.reference?.priceUsd)}</strong><span class="${clsPct(deep.reference?.change24hPct)}">${fmtPct(deep.reference?.change24hPct)} · 24h</span><small>Reference · USD</small>`;
  if (!deep.ohlcv || !deep.ohlcv.length) {
    $('chartSrc').textContent = '';
    $('chartEmpty').textContent = meta?.error
      ? `No active OHLCV pool candles for this asset's verified mints (${meta.error}), showing issuer matrix below.`
      : 'No pool with reported depth and at least $1,000 in daily volume. Review the issuers below.';
    $('chartEmpty').style.display = 'flex';
    chart.style.display = 'none';
    $('chartMeta').innerHTML = '';
    drawChart();
    return;
  }
  chart.style.display = 'block';
  $('chartEmpty').style.display = 'none';
  drawChart();
  $('chartSrc').textContent = meta ? `1H · ${meta.poolName || ''} · ${meta.dex || ''}` : '';
  $('chartMeta').innerHTML = `
    <span>High <b class="num">${fmtUsd(meta?.high48h)}</b></span>
    <span>Low <b class="num">${fmtUsd(meta?.low48h)}</b></span>
    <span>Volatility <span class="vol-badge num">${meta?.realizedVolAnnualPct != null ? meta.realizedVolAnnualPct.toFixed(0) + '% ann.' : '-'}</span></span>
    <span style="color:var(--dim)">${deep.ohlcv.length} hourly bars · ${esc(meta?.fetchedAt?.slice(11, 19) || '')} UTC</span>`;
}

function renderIssuerMatrix() {
  const deep = state.deep;
  if (!deep.issuers.length) {
    $('issuerGrid').innerHTML = `<div style="color:var(--dim);font-family:var(--mono);font-size:11px;padding:12px">
      No verified Solana issuer mints indexed for this asset yet, this asset may trade only on other chains. Never trust a lookalike mint.</div>`;
    return;
  }
  $('issuerGrid').innerHTML = [...deep.issuers].sort((a,b) => {
    const aLive = a.topPool?.priceUsd > 0 ? 1 : 0;
    const bLive = b.topPool?.priceUsd > 0 ? 1 : 0;
    if (aLive !== bLive) return bLive - aLive;
    return (b.topPool?.reserveUsd ?? 0) - (a.topPool?.reserveUsd ?? 0);
  }).map(i => {
    const p = i.topPool;
    const dev = (p?.priceUsd != null && deep.reference?.priceUsd != null)
      ? (p.priceUsd - deep.reference.priceUsd) / deep.reference.priceUsd * 10000 : null;
    const auditBits = [];
    if (i.audit?.verifiedOnChain) {
      auditBits.push(`<span class="ok">on-chain ✓</span>`);
      auditBits.push(`${i.audit.isToken2022 ? 'Token-2022' : 'SPL'}`);
      if (i.audit.supplyUi != null) auditBits.push(`supply ${fmtNum(i.audit.supplyUi, 0)}`);
      auditBits.push(i.audit.freezeAuthority || i.audit.mintAuthority
        ? '<span class="reg">issuer control retained</span>' : '<span class="ok">authorities renounced</span>');
    } else {
      auditBits.push('mainnet audit unavailable');
    }
    return `<div tabindex="0" role="button" class="issuer-card ${i.mint === state.selectedMint ? 'selected' : ''}" data-mint="${i.mint}">
      <div class="issuer-head">
        <span class="issuer-name">${esc(i.issuer)}</span>
        <span class="issuer-sym">${esc(i.symbol || '')}</span>
      </div>
      <div class="mint-line"><a href="https://solscan.io/token/${i.mint}" target="_blank" rel="noopener">${shortMint(i.mint)} ↗</a></div>
      ${p?.priceUsd > 0 ? `
      <div class="kv"><span class="k">pool price</span><span class="v num">${fmtUsd(p?.priceUsd)}</span></div>
      <div class="kv"><span class="k">reserve depth</span><span class="v num">${fmtUsd(p?.reserveUsd, 0)}</span></div>
      <div class="kv"><span class="k">24h volume</span><span class="v num">${fmtUsd(p?.volume24hUsd, 0)}</span></div>
      <div class="kv"><span class="k">dev vs reference</span><span class="v num ${dev != null && Math.abs(dev) > 250 ? 'dn' : dev != null && Math.abs(dev) > 50 ? 'warn' : ''}">${dev != null ? fmtBps(dev) : '-'}</span></div>
      <div class="kv"><span class="k">dex</span><span class="v">${esc(p?.dex || '-')}</span></div>`
      : `<div class="issuer-empty"><span class="no-pool-pill">No active Solana DEX pool yet</span></div>
         ${i.audit?.supplyUi != null ? `<div class="kv"><span class="k">on-chain supply</span><span class="v num">${fmtNum(i.audit.supplyUi, 0)}</span></div>` : ''}
         <div class="kv"><span class="k">explorer</span><span class="v"><a style="color:var(--cyan);text-decoration:none" href="https://solscan.io/token/${i.mint}" target="_blank" rel="noopener">view on Solscan ↗</a></span></div>`}
      <div class="audit-line">${auditBits.join(' · ')}</div>
    </div>`;
  }).join('');
  document.querySelectorAll('.issuer-card').forEach(el => {
    el.onclick = event => {
      if (event.target.closest('a')) return;
      state.selectedMint = el.dataset.mint;
      renderIssuerMatrix();
      reset();
      runEvaluation();
      if (innerWidth <= 1020) $('ticket').scrollIntoView();
    };
  });
}

/* ---------------- arbiter ---------------- */
function setPfd(kind, text, sub) {
  const el = $('pfdBanner');
  el.className = 'pfd-banner pfd-' + kind;
  el.innerHTML = esc(text) + (sub ? `<div class="pfd-sub num">${esc(sub)}</div>` : '');
}

function bindChips(sel, cb) {
  document.querySelectorAll(sel).forEach(b => {
    b.onclick = () => {
      document.querySelectorAll(sel).forEach(x => x.classList.remove('sel'));
      b.classList.add('sel');
      cb(b); reset();
    };
  });
}
bindChips('.chipbtn.usd', b => { state.orderUsd = Number(b.dataset.usd); $('customUsd').value = ''; });
bindChips('.chipbtn.slip', b => { state.maxSlippageBps = Number(b.dataset.bps); });
$('customUsd').oninput = () => {
  const v = Number($('customUsd').value);
  state.orderUsd = v;
  reset();
  {
    document.querySelectorAll('.chipbtn.usd').forEach(x => x.classList.remove('sel'));
  }
};
$('sideBuy').onclick = () => { state.side = 'BUY'; reset(); $('sideBuy').classList.add('sel'); $('sideSell').classList.remove('sel'); };
$('sideSell').onclick = () => { state.side = 'SELL'; reset(); $('sideSell').classList.add('sel'); $('sideBuy').classList.remove('sel'); };

async function runEvaluation() {
  reset();
  const token = revision;
  if (!(state.orderUsd >= 0.01 && state.orderUsd <= 1e8)) return setPfd('veto','Check order size','Enter $0.01 to $100 million.');
  if (!state.selectedMint) {
    setPfd('veto', 'HOLD SHORT, NO VERIFIED MINT', 'this asset has no verified Solana issuer mint to evaluate');
    return;
  }
  setPfd('idle', 'EVALUATING…', 'querying live CoinGecko + Solana mainnet');
  $('runEval').disabled = true;
  try {
    const v = await api('evaluate', {
      method: 'POST',
      body: JSON.stringify({
        assetId: state.assetId, mint: state.selectedMint,
        side: state.side, orderUsd: state.orderUsd, maxSlippageBps: state.maxSlippageBps
      })
    });
    if (revision !== token) return;
    state.verdict = v;
    setTimeout(() => {
      if (state.verdict === v && !document.hidden) {
        evaluate();
      }
    }, 90000);
    renderVerdict(v);
    refreshBlackbox();
  } catch {
    if (revision === token) setPfd('veto', 'EVALUATION ERROR', 'upstream unavailable, do not trade blind');
  } finally {
    if (revision === token) $('runEval').disabled = false;
  }
}
$('runEval').onclick = runEvaluation;

function renderVerdict(v) {
  if (!v || v.error) {
    setPfd('veto', 'EVALUATION ERROR', esc(v?.error || 'unknown'));
    return;
  }
  const cost = v.totalExecutionCostBps != null ? `${Math.round(v.totalExecutionCostBps)} bps estimated cost` : 'cost unknown';
  if (v.verdict === 'CLEARED_TO_EXECUTE') {
    setPfd('clear', 'CHECKS PASSED', `${cost} · est. slippage $${v.slippageUsd?.toFixed(2) ?? '-'}`);
    speak('Cleared to execute');
  } else if (v.verdict === 'CAUTION_REVIEW_ROUTE') {
    setPfd('caution', 'CAUTION · REVIEW', v.betterVenue ? `${v.betterVenue.issuer} is worth comparing` : cost);
    speak('Caution. Review route.');
  } else {
    setPfd('veto', 'HOLD SHORT, TRADE VETOED', v.reasons.some(r => r.code === 'VETO_POOL_DEPEG')
      ? `${fmtUsd(v.poolPrice)} vs ${fmtUsd(v.refPrice)} reference · ${fmtPct(v.deviationBps / 100)}`
      : v.reasons.find(r => r.code.startsWith('VETO'))?.detail || '');
    speak('Hold short. Trade vetoed.');
  }

  const shortLabel = code => code.replace(/^(VETO|WARN|PASS|INFO)_/, '').replaceAll('_', ' ');
  const metricOf = r => {
    /* first crisp clause of the detail, trimmed for the mini-card */
    const d = String(r.detail || '');
    const first = d.split(/\.\s|;/)[0].replace(/\.$/, '');
    return first.length > 52 ? first.slice(0, 50) + '…' : first;
  };
  $('rulesList').innerHTML = v.reasons.map(r => {
    const kind = r.code.startsWith('VETO') ? 'veto' : r.code.startsWith('WARN') ? 'warn' : r.code.startsWith('PASS') ? 'pass' : 'info';
    const badge = kind === 'veto' ? 'VETO' : kind === 'warn' ? 'WARN' : kind === 'pass' ? 'PASS' : 'INFO';
    return `<div class="rule-row" title="${esc(r.detail)}">
      <span class="rule-badge ${kind}">${badge}</span>
      <div class="rule-body" style="min-width:0">
        <div class="rule-mini-label">${esc(shortLabel(r.code))}</div>
        <div class="rule-mini-metric num">${esc(metricOf(r))}</div>
      </div>
    </div>`;
  }).join('');

  if (v.impactBps != null) {
    $('metrics').insertAdjacentHTML('beforeend', `<div class="rule-metrics" style="padding:4px 8px">
      <span>impact <b class="num">${Math.round(v.impactBps)} bps</b></span>
      <span>fee <b class="num">${v.dexFeeBps} bps</b></span>
      <span>est. cost <b class="num">${v.slippageUsd != null ? '$' + v.slippageUsd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '-'}</b></span>
      <span>size limit <b class="num">${fmtUsd(Math.floor(v.safeOrderUsd), 0)}</b></span>
    </div>`);
  }

  $('logPaper').disabled = v.reasons.some(r => r.code === 'VETO_UNVERIFIED_MINT');
  $('logPaper').textContent = v.verdict === 'HOLD_SHORT_VETO' ? 'Log no trade' : 'Log paper trade';
  $('openJupiter').disabled = !v.jupiterUrl;
  state.jupiterUrl = v.jupiterUrl;
}

$('openJupiter').onclick = () => {
  if (state.verdict?.jupiterUrl) open(state.verdict.jupiterUrl, '_blank', 'noopener');
};
$('copyBlink').onclick = async () => {
  const url = new URL('./api/actions/guard', location.href);
  url.search = new URLSearchParams({asset:state.assetId,usd:state.orderUsd,mint:state.selectedMint,limit:state.maxSlippageBps});
  try { await navigator.clipboard.writeText(url.href); $('copyBlink').textContent = 'Copied ✓'; }
  catch { $('copyBlink').textContent = 'Clipboard unavailable'; }
  setTimeout(() => $('copyBlink').textContent = 'Copy buy Blink', 1800);
};
$('copyBlink').title = 'Read-only buy check · selected mint and cost limit';
$('logPaper').onclick = async () => {
  const v = state.verdict;
  if (!v) return;
  $('logPaper').disabled = true;
  try {
    await api('paper-trades', {method:'POST',body:JSON.stringify(v)});
    await Promise.all([refreshPaperTrades(),refreshBlackbox()]);
    if (v === state.verdict) {
      $('logPaper').textContent = 'Logged ✓';
      $('paper').scrollIntoView({block:'center'});
    }
  } catch {
    if (v === state.verdict) $('logPaper').textContent = 'Recheck order';
  }
};

function preset(asset, usd, limit, trap) {
  return async () => {
    const result = selectAsset(asset);
    setPfd('idle','Loading preset…','Checking issuer and pool data');
    if (innerWidth <= 1020) $('ticket').scrollIntoView();
    if (!await result) return;
    $('sideBuy').click();
    document.querySelectorAll('.chipbtn.usd').forEach(x => x.classList.toggle('sel', +x.dataset.usd === usd));
    document.querySelectorAll('.chipbtn.slip').forEach(x => x.classList.toggle('sel', +x.dataset.bps === limit));
    $('customUsd').value = document.querySelector('.usd.sel') ? '' : usd;
    state.orderUsd = usd; state.maxSlippageBps = limit;
    if (trap === 'fake') state.selectedMint = 'BAONKfakeScamMint11111111111111111111111';
    if (trap === 'depeg') state.selectedMint = state.deep.issuers.find(i => i.symbol?.toLowerCase() === 'rklbon')?.mint;
    renderIssuerMatrix();
    if (innerWidth <= 1020) $('ticket').scrollIntoView();
    await runEvaluation();
  };
}
$('presetSafe').onclick = preset('spacex',2500,200);
$('presetStress').onclick = preset('spacex',150000,100);
$('presetFake').onclick = preset('boeing',500,100,'fake');
$('presetDepeg').onclick = preset('rocket-lab',1000,100,'depeg');

/* ---------------- catalysts ---------------- */
async function refreshCatalysts() {
  const c = await api('catalysts').catch(() => null);
  if (!c) { $('catalysts').innerHTML = '<div style="color:var(--dim);font-size:11px">catalyst feed unavailable</div>'; return; }
  renderCatalystData(c);
}
function renderCatalystData(c) {
  let html = '';
  for (const l of (c.launches?.items || []).slice(0, 4)) {
    html += `<div class="cat-item"><span class="cat-kind launch">launch</span>${esc(l.name)}
      <div class="cat-meta num">${esc(l.status || '')} · NET ${esc((l.net || '').replace('T', ' ').slice(0, 16))} UTC${l.pad ? ' · ' + esc(l.pad) : ''}${l.tickers.length ? ' · watches: ' + l.tickers.join(', ') : ''}</div></div>`;
  }
  for (const f of (c.faa?.items || []).slice(0, 4)) {
    html += `<div class="cat-item"><span class="cat-kind ${f.kind}">${esc(f.kind.replace(/_/g, ' '))}</span>${esc(f.airport)} ${f.reason ? '- ' + esc(f.reason) : ''}
      <div class="cat-meta num">${f.endTime ? 'end ' + esc(f.endTime) : ''}${f.avgDelay ? 'avg delay ' + esc(f.avgDelay) : ''} · watches: ${f.tickers.join(', ')}</div></div>`;
  }
  if (!c.faa.ok) html += '<p>FAA feed unavailable</p>';
  if (!c.launches.ok) html += '<p>Launch feed unavailable</p>';
  if (!html) html = '<div style="color:var(--dim);font-size:11px">no active operational catalysts in this window</div>';
  html += `<div class="evidence-note">Honest catalyst rule: schedule/weather alone does not confirm a price move. Events are evidence inputs, never fabricated signals.</div>`;
  $('catalysts').innerHTML = html;
}

/* ---------------- paper trades ---------------- */
async function refreshPaperTrades() {
  const r = await api('paper-trades').catch(() => null);
  if (!r || !Array.isArray(r.trades)) return;
  renderPaperData(r);
}
function renderPaperData(r) {
  const t = r.totals;
  $('ptTotals').textContent = `Shared · net ${fmtUsd(t.edgeUsd)}`;
  if (!r.trades.length) {
    $('paperTrades').innerHTML = '<div style="color:var(--dim);font-size:11px;font-family:var(--mono)">no paper trades yet, run a hold-short check and log one</div>';
    return;
  }
  $('paperTrades').innerHTML = `<table class="pt-table"><tr><th>time</th><th>asset</th><th>side</th><th>size</th><th>entry</th><th>live</th><th>cost</th><th>net vs $0</th></tr>` +
    r.trades.slice(0, 8).map(x => `<tr>
      <td>${esc((x.ts || '').slice(11, 19))}</td>
      <td>${esc(x.assetId?.slice(0, 8) || '')}</td>
      <td class="${x.side === 'HOLD_SHORT' ? '' : x.side === 'BUY' ? 'pos' : 'neg'}">${esc(x.side)}</td>
      <td class="num">${fmtUsd(x.orderUsd, 0)}</td>
      <td class="num">${fmtUsd(x.entryPrice)}</td>
      <td class="num">${fmtUsd(x.livePrice)}</td>
      <td class="num">${fmtUsd(x.slippageUsd)}</td>
      <td class="num ${x.edgeUsd == null ? '' : x.edgeUsd >= 0 ? 'pos' : 'neg'}">${x.edgeUsd == null ? '-' : (x.edgeUsd >= 0 ? '+$' : '-$') + Math.abs(x.edgeUsd).toFixed(2)}</td>
    </tr>`).join('') + '</table>';
}

/* ---------------- blackbox + provenance ---------------- */
async function refreshBlackbox() {
  const bb = await api('blackbox').catch(() => null);
  if (!bb) return;
  renderBlackboxData(bb);
}
function renderBlackboxData(bb) {
  const badge = $('chainBadge');
  badge.textContent = bb.intact ? `CHAIN INTACT ✓ · ${bb.count}` : 'CHAIN CORRUPTED ✗';
  badge.className = 'chain-badge ' + (bb.intact ? 'ok' : 'bad');
  $('bbHead').textContent = bb.headHash ? `head ${bb.headHash}` : 'genesis pending';
  const verdictLabel = v => v === 'CLEARED_TO_EXECUTE' ? 'CLEAR' : v === 'HOLD_SHORT_VETO' ? 'VETO' : 'CAUTION';
  const humanize = s => String(s || '').replace(/^(VETO|WARN|PASS|INFO)_/, '').replaceAll('_', ' ').toLowerCase();
  $('bbList').innerHTML = (bb.entries || []).map(e => {
    const vc = e.verdict === 'CLEARED_TO_EXECUTE' ? 'v-cleared' : e.verdict === 'HOLD_SHORT_VETO' ? 'v-veto' : 'v-caution';
    const reasons = (e.reasons || []).slice(0, 2).map(humanize).filter(Boolean).join('; ');
    return `<div class="bb-entry"><span class="bb-badge ${vc}">${verdictLabel(e.verdict)}</span>${esc(e.assetId || '')} · $${fmtNum(e.orderUsd, 0)}
      <div class="bb-meta">#${e.seq} · ${esc((e.ts || '').slice(11, 19))} UTC${reasons ? ' · ' + esc(reasons) : ''}</div></div>`;
  }).join('') || '<div>no entries yet</div>';
}

/* ---------------- wallet ---------------- */
$('walletBtn').onclick = async () => {
  const panel = $('walletPanel');
  panel.classList.toggle('open');
  if (!panel.classList.contains('open')) return;
  if (state.wallet) return loadWallet(state.wallet);
  const provider = window.phantom?.solana ?? (window.solana?.isPhantom ? window.solana : window.solflare);
  if (provider) {
    try {
      const resp = await provider.connect();
      state.wallet = (resp?.publicKey ?? provider.publicKey).toString();
      $('walletBtn').textContent = `◈ ${state.wallet.slice(0, 4)}…${state.wallet.slice(-4)}`;
      $('walletBtn').classList.add('active');
      loadWallet(state.wallet);
    } catch { /* user declined, fall back to inspect mode */ }
  }
};
let walletRequest = 0;
async function loadWallet(addr) {
  $('walletOut').innerHTML = '<div class="skeleton" style="height:70px"></div>';
  const snapshot = ++walletRequest;
  const w = await api(`wallet/${encodeURIComponent(addr)}`).catch(() => null);
  if (snapshot !== walletRequest) return;
  if (!w || w.error) {
    $('walletOut').innerHTML = `<div style="color:var(--crimson);font-size:11px;font-family:var(--mono)">${esc(w?.error || 'RPC unavailable')}</div>`;
    return;
  }
  const rows = [`<div class="w-addr">${esc(addr)}</div><div class="w-row"><span>SOL</span><span class="num">${w.sol != null ? w.sol.toFixed(4) : '-'} SOL</span></div>`];
  for (const t of (w.tokens || []).slice(0, 12)) {
    rows.push(`<div class="w-row"><span>${esc(t.symbol || shortMint(t.mint))}${t.isToken2022 ? ' <small style="color:var(--dim)">T22</small>' : ''}${t.known ? ' <small style="color:var(--emerald)">RWA</small>' : ''}</span><span class="num">${fmtNum(t.uiAmount, 4)}</span></div>`);
  }
  if (!(w.tokens || []).length) rows.push('<div style="color:var(--dim);font-size:10px;font-family:var(--mono);margin-top:6px">no SPL/Token-2022 balances on this address</div>');
  rows.push('<div style="color:var(--dim);font-size:9px;font-family:var(--mono);margin-top:8px">live Solana Mainnet RPC · getBalance + getTokenAccountsByOwner (SPL + Token-2022)</div>');
  $('walletOut').innerHTML = rows.join('');
}
$('inspectBtn').onclick = () => {
  const a = $('inspectAddr').value.trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) { $('walletOut').textContent='Enter a valid public address.'; return; }
  loadWallet(a);
};
$('sampleAddr').onclick = () => {
  const sample = '11111111111111111111111111111112';
  $('inspectAddr').value = sample;
  loadWallet(sample);
};
document.addEventListener('click', ev => {
  const panel = $('walletPanel');
  if (panel.classList.contains('open') && !panel.contains(ev.target) && ev.target !== $('walletBtn')) {
    panel.classList.remove('open');
  }
});

/* ---------------- boot + refresh loops ---------------- */
function paintBootstrap(d) {
  if (!d?.markets?.assets) return;
  state.markets = d.markets;
  renderWatchlist();
  renderAlerts();
  if (d.deep && d.deep.asset?.id === state.assetId && !d.deep.error) {
    assetCache.set(state.assetId, { at: Date.now(), data: d.deep });
    applyDeepData(d.deep);
  }
  if (d.verdict && !d.verdict.error && state.selectedMint === d.verdict.mint) {
    state.verdict = d.verdict;
    renderVerdict(d.verdict);
  }
  if (d.catalysts) renderCatalystData(d.catalysts);
  if (d.paperTrades?.trades) renderPaperData(d.paperTrades);
  if (d.blackbox) renderBlackboxData(d.blackbox);
}

async function boot() {
  /* provenance is part of the blackbox card footer */
  renderProvenance();

  /* instant paint from the last visit: full deck in ~15ms, zero skeletons */
  try {
    const raw = localStorage.getItem('hss_boot_v1');
    if (raw) {
      const cached = JSON.parse(raw);
      if (cached?.data?.markets && Date.now() - cached.ts < 600_000) paintBootstrap(cached.data);
    }
  } catch { /* corrupted cache is fine, live fetch follows */ }

  /* one single gzipped request replaces six sequential round trips */
  const d = await api('bootstrap').catch(() => null);
  if (d?.markets) {
    paintBootstrap(d);
    try { localStorage.setItem('hss_boot_v1', JSON.stringify({ ts: Date.now(), data: d })); } catch { /* storage full */ }
  } else {
    /* fallback: original multi-request boot if bootstrap is unavailable */
    selectAsset(state.assetId);
    updateMarkets();
    refreshCatalysts();
    refreshPaperTrades();
    refreshBlackbox();
  }
}

function renderProvenance() {
  /* endpoints cited are static knowledge of what the server uses per view */
  $('provenance').innerHTML = `<div style="font-family:var(--mono);font-size:9px;letter-spacing:.1em;color:var(--dim);margin-bottom:4px">COINGECKO ENDPOINT PROVENANCE</div>` +
    [
      '/rwas/markets?asset_type=stock, reference prices',
      '/rwas/{id}?tokens=true, verified Solana mints',
      '/onchain/simple/networks/solana/token_price, live on-chain prices',
      '/onchain/networks/solana/tokens/{mint}/pools, DEX pools/depth',
      '/onchain/networks/solana/pools/{pool}/ohlcv/hour, 48h candles'
    ].map(l => `<div class="prov-line"><span>${esc(l)}</span></div>`).join('');
}

document.addEventListener('keydown',e => {
  if (e.key === 'Escape') $('walletPanel').classList.remove('open');
  if (e.target.matches('[role=button]') && ['Enter',' '].includes(e.key)) {
    e.preventDefault(); e.target.click();
  }
});
async function updateMarkets() {
  const m = await api('markets').catch(() => null);
  if (m && m.assets) {
    state.markets = m;
    renderWatchlist();
    renderAlerts();
  } else $('alerts').textContent = 'Market feed unavailable · retrying';
}
setInterval(async () => {
  if (document.hidden) return;
  updateMarkets();
  const token = request;
  const deep = await api('asset/' + state.assetId).catch(() => null);
  if (deep && token === request) {
    state.deep = deep; renderChartSection(); renderIssuerMatrix();

  }
}, 45_000);
setInterval(refreshCatalysts, 300_000);
setInterval(refreshPaperTrades, 60_000);
setInterval(() => { $('ftClock').textContent = new Date().toISOString().slice(11, 19) + ' UTC'; }, 1000);

boot();
