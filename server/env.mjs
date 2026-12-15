/*
 * env.mjs - Minimal .env loader. Never logs, prints or exposes values.
 * Existing process.env entries always win.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadEnv() {
  const file = path.join(root, '.env');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return; // no .env - run on public endpoints
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

export function getEnv() {
  return {
    coingeckoKey: process.env.COINGECKO_API_KEY || '',
    coingeckoBase: process.env.COINGECKO_API_BASE || 'https://pro-api.coingecko.com/api/v3',
    solanaRpc: process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
    port: Number(process.env.PORT || 8094),
    publicBaseUrl: process.env.PUBLIC_BASE_URL || `http://localhost:${Number(process.env.PORT || 8094)}`
  };
}
