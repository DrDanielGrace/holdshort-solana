/*
 * catalysts.mjs - Live aviation & space operational catalysts.
 * Launch Library 2 (upcoming launches) + FAA NAS airport status (XML,
 * parsed with plain string scanning - zero external XML libs).
 * 5-minute cache, hard timeouts, graceful degradation.
 */
const CACHE_MS = 600_000;
let cache = null;
let cacheAt = 0;

const LAUNCH_TICKER_MAP = [
  [/spacex|falcon|starship/i, ['SPCX']],
  [/rocket\s?lab|electron|haste|neutron/i, ['RKLB']],
  [/blue\s?origin|new\s?glenn/i, ['SPCX']],
  [/ula|vulcan|atlas/i, ['LMT', 'BA']],
  [/ast\s?spacemobile|bluebird/i, ['ASTS']],
  [/intuitive|nova-c|im-\d/i, ['LUNR']]
];

const AVIATION_TICKERS = ['BA', 'GE', 'HON'];

async function fetchText(url, timeoutMs = 6000) {
  const ctrl = new AbortController();
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => { ctrl.abort(); resolve(null); }, timeoutMs);
  });
  const work = (async () => {
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { 'user-agent': 'holdshort-sol/1.0' } });
      if (!res.ok) { await res.body?.cancel?.().catch(() => {}); return null; }
      return await res.text();
    } catch {
      return null;
    }
  })();
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, timeoutMs = 8000) {
  const txt = await fetchText(url, timeoutMs);
  if (!txt) return null;
  try { return JSON.parse(txt); } catch { return null; }
}

/* Zero-dependency XML extraction: all elements with a given tag name. */
function xmlTags(xml, tag) {
  const out = [];
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g');
  let m;
  while ((m = re.exec(xml)) !== null) out.push(m[1]);
  return out;
}
function xmlText(xml, tag) {
  const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(xml);
  return m ? m[1].replace(/<[^>]+>/g, '').trim() : null;
}

const LAUNCH_URLS = [
  'https://ll.thespacedevs.com/2.2.0/launch/upcoming/?limit=10',
  'https://lldev.thespacedevs.com/2.2.0/launch/upcoming/?limit=10'
];

async function loadLaunches() {
  let json = null;
  let source = LAUNCH_URLS[0];
  for (const url of LAUNCH_URLS) {
    const res = await fetchJson(url);
    if (res?.results) { json = res; source = url; break; }
  }
  if (!json?.results) return { items: [], ok: false, source };
  const items = json.results.map(l => {
    const text = `${l.name || ''} ${l.rocket?.configuration?.full_name || ''} ${l.launch_service_provider?.name || ''}`;
    const tickers = new Set();
    for (const [re, syms] of LAUNCH_TICKER_MAP) {
      if (re.test(text)) syms.forEach(s => tickers.add(s));
    }
    return {
      kind: 'launch',
      name: l.name || 'Unknown launch',
      provider: l.launch_service_provider?.name || null,
      vehicle: l.rocket?.configuration?.full_name || null,
      pad: l.pad?.name || null,
      net: l.net || null,
      status: l.status?.name || null,
      statusAbbrev: l.status?.abbrev || null,
      tickers: [...tickers]
    };
  });
  return { items, ok: true, source };
}

async function loadFaa() {
  const xml = await fetchText('https://nasstatus.faa.gov/api/airport-status-information');
  if (!xml?.includes('<AIRPORT_STATUS_INFORMATION>')) return { items: [], ok: false };
  const items = [];
  for (const entry of xmlTags(xml, 'Ground_Stop_List')) {
    for (const prog of xmlTags(entry, 'Program')) {
      const arpt = xmlText(prog, 'ARPT');
      if (!arpt) continue;
      items.push({
        kind: 'ground_stop',
        airport: arpt,
        reason: xmlText(prog, 'Reason') || xmlText(entry, 'Reason') || null,
        endTime: xmlText(prog, 'End_Time') || null,
        tickers: AVIATION_TICKERS
      });
    }
    if (!xmlTags(entry, 'Program').length) {
      const arpt = xmlText(entry, 'ARPT');
      if (arpt) {
        items.push({ kind: 'ground_stop', airport: arpt, reason: xmlText(entry, 'Reason') || null, endTime: xmlText(entry, 'End_Time') || null, tickers: AVIATION_TICKERS });
      }
    }
  }
  for (const entry of xmlTags(xml, 'Ground_Delay')) {
    const arpt = xmlText(entry, 'ARPT');
    if (!arpt) continue;
    items.push({
      kind: 'ground_delay',
      airport: arpt,
      reason: xmlText(entry, 'Reason') || null,
      avgDelay: xmlText(entry, 'Avg') || xmlText(entry, 'AVG') || null,
      tickers: AVIATION_TICKERS
    });
  }
  for (const entry of xmlTags(xml, 'Airport_Closure_List').flatMap(list => xmlTags(list, 'Airport'))) {
    const arpt = xmlText(entry, 'ARPT');
    if (!arpt) continue;
    items.push({ kind: 'airport_closure', airport: arpt, reason: xmlText(entry, 'Reason') || null, tickers: AVIATION_TICKERS });
  }
  return { items, ok: true };
}

let pending;
export function getCatalysts() {
  return pending ??= load().finally(() => { pending = null; });
}
async function load() {
  if (cache && Date.now() - cacheAt < (cache.launches.ok && cache.faa.ok ? CACHE_MS : 60000)) return cache;
  const [launches, faa] = await Promise.all([loadLaunches(), loadFaa()]);
  cache = {
    fetchedAt: new Date().toISOString(),
    launches,
    faa,
    sources: {
      launches: launches.source || LAUNCH_URLS[0],
      faa: 'https://nasstatus.faa.gov/api/airport-status-information'
    }
  };
  cacheAt = Date.now();
  return cache;
}

/* Honest catalyst assessment per asset symbol. */
export function catalystAssessment(catalysts, symbol) {
  const hits = [];
  for (const l of catalysts.launches.items) {
    if (l.tickers.includes(symbol)) hits.push({ kind: l.kind, summary: `${l.name} — ${l.status || 'scheduled'} (NET ${l.net || 'TBD'})` });
  }
  for (const f of catalysts.faa.items) {
    if (f.tickers.includes(symbol)) hits.push({ kind: f.kind, summary: `${f.airport} ${f.kind.replace('_', ' ')}${f.reason ? ` — ${f.reason}` : ''}` });
  }
  if (!hits.length) {
    return {
      verdict: 'insufficient_evidence',
      note: 'Insufficient evidence — schedule/weather alone does not confirm a price move.',
      hits: []
    };
  }
  return {
    verdict: 'operational_event_observed',
    note: 'Verified operational events exist — but correlation is not causation; no price direction is implied.',
    hits
  };
}
