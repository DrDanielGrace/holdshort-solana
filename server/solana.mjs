/*
 * solana.mjs - Real Solana Mainnet JSON-RPC client.
 * 120s cache, polite throttling, supports both SPL Token and Token-2022.
 */
import { getEnv } from './env.mjs';

const CACHE_MS = 120_000;
const cache = new Map();
let rpcId = 0;

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

async function rpc(method, params) {
  const key = method + JSON.stringify(params);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9000);
  try {
    const res = await fetch(getEnv().solanaRpc, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
      signal: ctrl.signal
    });
    const json = await res.json();
    if (!res.ok || json.error || !json.result) throw new Error('Mainnet RPC unavailable');
    if (cache.size >= 200) cache.delete(cache.keys().next().value);
    cache.set(key, { data: json, at: Date.now() });
    return json;
  } finally {
    clearTimeout(timer);
  }
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export function isValidPubkey(s) {
  if (typeof s !== 'string' || !BASE58.test(s)) return false;
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(alphabet.indexOf(c));
  return s.match(/^1*/)[0].length + (n ? Math.ceil(n.toString(2).length / 8) : 0) === 32;
}

/* Inspect an SPL mint account on Solana mainnet. */
export async function inspectMint(mint) {
  if (!isValidPubkey(mint)) {
    return { mint, verifiedOnChain: false, error: 'invalid base58 mint address' };
  }
  try {
    const json = await rpc('getAccountInfo', [mint, { encoding: 'jsonParsed' }]);
    const acc = json?.result?.value;
    if (!acc) {
      return { mint, verifiedOnChain: false, error: 'account not found on Solana mainnet' };
    }
    const parsed = acc?.data?.parsed?.info || {};
    if (![TOKEN_PROGRAM, TOKEN_2022_PROGRAM].includes(acc.owner) ||
        acc.data?.parsed?.type !== 'mint' || !parsed.isInitialized || !Number.isInteger(parsed.decimals)) {
      return { mint, verifiedOnChain:false, error:'Not an initialised SPL mint' };
    }
    return {
      mint,
      program: acc.owner || null,
      decimals: parsed.decimals ?? null,
      supplyUi: parsed.supply != null && parsed.decimals != null
        ? Number(parsed.supply) / 10 ** parsed.decimals : null,
      mintAuthority: parsed.mintAuthority ?? null,
      freezeAuthority: parsed.freezeAuthority ?? null,
      isToken2022: acc.owner === TOKEN_2022_PROGRAM,
      verifiedOnChain: true
    };
  } catch (e) {
    return { mint, verifiedOnChain: false, error: String(e.message || e) };
  }
}

/* Fetch real wallet balances: SOL + all SPL/Token-2022 token accounts,
 * annotated against a list of known mints. */
export async function getWalletBalances(pubkey, knownMints = []) {
  if (!isValidPubkey(pubkey)) {
    return { error: 'invalid Solana address', pubkey };
  }
  try {
    const balJson = await rpc('getBalance', [pubkey]);
    const solLamports = balJson?.result?.value ?? null;

    const accounts = [];
    for (const program of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
      const tokJson = await rpc('getTokenAccountsByOwner', [
        pubkey,
        { programId: program },
        { encoding: 'jsonParsed' }
      ]);
      for (const entry of tokJson?.result?.value || []) {
        const info = entry?.account?.data?.parsed?.info;
        if (!info) continue;
        const amt = info?.tokenAmount;
        accounts.push({
          mint: info.mint,
          symbol: info.mint === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' ? 'USDC' : null,
          uiAmount: amt?.uiAmount ?? null,
          decimals: amt?.decimals ?? null,
          program,
          isToken2022: program === TOKEN_2022_PROGRAM,
          known: knownMints.includes(info.mint)
        });
      }
    }
    return {
      pubkey,
      sol: solLamports != null ? solLamports / 1e9 : null,
      tokens: accounts.filter(a => (a.uiAmount ?? 0) > 0).sort((a,b) => Number(!!b.symbol || b.known) - Number(!!a.symbol || a.known))
    };
  } catch (e) {
    return { error: String(e.message || e), pubkey };
  }
}
