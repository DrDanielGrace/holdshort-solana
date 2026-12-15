/*
 * roster.mjs - Verified Aerospace & Space RWA roster.
 * Asset IDs match CoinGecko /rwas market IDs; the verified Solana SPL mint
 * for every issuer is resolved live from /rwas/{id}?tokens=true and cached.
 */
export const GROUPS = {
  SPACE: 'Space & Launch',
  AVIATION: 'Commercial & Defense Aviation',
  SYSTEMS: 'Aerospace Systems & AI'
};

export const ROSTER = [
  { id: 'spacex',                 symbol: 'SPCX', name: 'SpaceX',               group: GROUPS.SPACE },
  { id: 'rocket-lab',             symbol: 'RKLB', name: 'Rocket Lab',           group: GROUPS.SPACE },
  { id: 'ast-spacemobile',        symbol: 'ASTS', name: 'AST SpaceMobile',      group: GROUPS.SPACE },
  { id: 'intuitive-machines',     symbol: 'LUNR', name: 'Intuitive Machines',   group: GROUPS.SPACE },
  { id: 'boeing',                 symbol: 'BA',   name: 'Boeing',               group: GROUPS.AVIATION },
  { id: 'lockheed',               symbol: 'LMT',  name: 'Lockheed Martin',      group: GROUPS.AVIATION },
  { id: 'general-electric',       symbol: 'GE',   name: 'GE Aerospace',         group: GROUPS.AVIATION },
  { id: 'honeywell',              symbol: 'HON',  name: 'Honeywell Aerospace',  group: GROUPS.SYSTEMS },
  { id: 'palantir-technologies',  symbol: 'PLTR', name: 'Palantir Technologies',group: GROUPS.SYSTEMS }
];

export const assetById = (id) => ROSTER.find(a => a.id === id) || null;
