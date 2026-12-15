/*
 * blinks.mjs - Authentic Solana Actions / Blinks v2 endpoints.
 */
import { getEnv } from './env.mjs';


export const BLINK_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Action-Version, X-Blockchain-Ids',
  'access-control-expose-headers': 'X-Action-Version, X-Blockchain-Ids',
  'x-action-version': '2.2',
  'x-blockchain-ids': 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
};

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

export function actionsJson() {
  const prefix = new URL(getEnv().publicBaseUrl).pathname.replace(/\/$/, '');
  const route = prefix + '/api/actions/**';
  return { rules: [{ pathPattern:route, apiPath:route }] };
}

export function jupiterSwapUrl(mint, side) {
  const pair = side === 'SELL' ? [mint, USDC_MINT] : [USDC_MINT, mint];
  return 'https://jup.ag/swap/' + pair.join('-');
}

export function guardActionGet({ asset, usd, chosen, limit }) {
  const base = getEnv().publicBaseUrl + '/api/actions/guard?asset=' + asset.id
    + '&limit=' + limit + (chosen ? '&mint=' + chosen : '');
  return {
    type:'action', icon:getEnv().publicBaseUrl + '/icon.svg',
    title:`HoldShort Solana · ${asset.symbol} buy check`,
    description:`Check ${chosen || 'the leading priced mint by reserve'} at a ${limit} bps cost limit. Read only. Data by CoinGecko API.`,
    label:'Check $' + usd,
    links: {
      actions: [
        ...[...new Set([usd,500,2500,10000])].slice(0,3).map(size => ({
          type:'post', label:'Check $' + size.toLocaleString('en-US'), href:`${base}&usd=${size}`
        })),
        {
          type: 'post',
          label: 'Custom USD check',
          href: `${base}&usd={usd}`,
          parameters: [{ name: 'usd', label: 'Order size in USD', required: true }]
        }
      ]
    }
  };
}

export function guardActionPost({ verdict:v, mint, assetLabel }) {
  const memo = `HOLDSHORT:${assetLabel}:${v.verdict}:${v.orderUsd}USD:${v.ts}`;
  const reason = v.reasons.find(r => r.code.startsWith('VETO')) ?? v.reasons.find(r => r.code.startsWith('WARN')) ?? v.reasons.find(r => r.rule === 'SLIPPAGE_GATE');
  return {
    type:'post', message:v.verdict, memo, jupiterUrl:v.jupiterUrl,
    links:{ next:{ type:'inline', action:{
      type:'completed', icon:getEnv().publicBaseUrl + '/icon.svg',
      title:`${assetLabel} · $${v.orderUsd} · ${v.verdict.replaceAll('_',' ')}`,
      description:`${reason.detail} Mint ${mint}. Read only. Data by CoinGecko API.`,
      label:'Check complete'
    }}}
  };
}
