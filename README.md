# HoldShort Solana (HSS)

Pre-trade safety arbiter for aerospace tokenized stocks on Solana.

**CoinGecko x Superteam "Long Tail" Hackathon, Trading and Financial Markets track.**
**Daniel Ayobamidele Grace (Creative Grace). MIT license. Zero external dependencies.**

- **Live demo:** https://hackathon.creativegrace.tech/holdshort-sol/
- **Repo:** https://github.com/DrDanielGrace/holdshort-solana

## The problem

Nine major aerospace and space stocks (SpaceX, Rocket Lab, Boeing, Lockheed Martin,
GE Aerospace, Honeywell, Palantir, AST SpaceMobile, Intuitive Machines) now trade 24/7
on Solana across multiple issuers (xStocks, Ondo, Backpack, Securitize) and multiple
DEXes. Three real hazards cost traders money every day:

1. **Cross-issuer spreads.** The same stock trades at different prices on different
   issuer mints, sometimes 47 to 114+ bps apart on SpaceX alone.
2. **Fake lookalike tickers.** Searching for a real ticker can surface a scam pool
   with a near-identical symbol.
3. **Depegged illiquid pools.** Thin pools can quote prices wildly off reference,
   and a market order walks the book before the trader notices.

## What it does

HoldShort Solana pins every asset to its verified Solana SPL mint from CoinGecko,
compares every live issuer and DEX pool side by side, and runs a deterministic
6-rule pre-trade safety arbiter before any execution:

1. **Mint audit.** The mint must match the verified CoinGecko registry entry.
   Fake lookalikes are vetoed. Token-2022 issuer controls are shown transparently.
2. **Liquidity depth gate.** Orders too large for the pool reserve are vetoed or warned.
3. **Exact AMM slippage math.** Constant-product price impact plus DEX fee, with a
   computed maximum safe clip size in USD.
4. **Depeg and cross-issuer divergence gate.** Deviation over 250 bps from the
   CoinGecko reference price is vetoed. Between 50 and 250 bps, the arbiter names
   the better venue.
5. **Quote freshness and volume gate.** Dead or empty pools are vetoed.
6. **Catalyst evidence discipline.** Live FAA ground stops and Launch Library 2
   launch events are shown, but schedule alone never becomes a fake trading signal.

Every evaluation is appended to a SHA-256 hash-chained black box. Flip one bit
and chain verification fails. Paper trades are tracked against a do-nothing
benchmark so traders see the real cost of trading thin pools.

The app also connects Phantom or Solflare wallets and reads live SOL, USDC, SPL, and
Token-2022 balances from Solana Mainnet RPC, and it ships authentic Solana
Actions/Blinks v2 endpoints.

## How CoinGecko API is used

**Data by CoinGecko API** (Analyst Pro, with graceful public fallback):

| Endpoint | Used for |
|---|---|
| `GET /rwas/markets?asset_type=stock` | reference prices, market caps, 24h change |
| `GET /rwas/{id}?tokens=true` | verified Solana SPL mints per issuer |
| `GET /onchain/simple/networks/solana/token_price/{mints}` | bulk live on-chain prices, volume, reserve |
| `GET /onchain/networks/solana/tokens/{mint}/pools` | live DEX pools, depth, dex identity |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour` | 48h hourly candles for the chart and volatility |

## How Solana is used

- **Mainnet RPC** `getAccountInfo` (jsonParsed): live mint audit, supply, decimals,
  mint/freeze authority status, Token-2022 detection.
- **Mainnet RPC** `getBalance` + `getTokenAccountsByOwner` (both SPL and Token-2022
  programs): live wallet balances for connected or inspected addresses.
- **Solana Actions / Blinks v2**: `GET/POST /api/actions/guard` returns a complete
  action card with the live verdict and a verified-mint Jupiter swap link.
- **Verified-mint routing**: Jupiter links are built only from registry-verified mints.

## Run it locally

```bash
cp .env.example .env      # add your CoinGecko Analyst Pro key (optional, public fallback works)
npm start                 # serves http://localhost:8094
npm test                  # arbiter unit tests
npm run smoke             # live end-to-end smoke test
```

Node.js 22+. No `npm install` needed: there are zero external dependencies.

## Screenshots

![Flight deck top](docs/screenshots/hs-top.png)
![Full flight deck](docs/screenshots/hs-full.png)
![Mobile layout](docs/screenshots/hs-mobile.png)

## Layout

```
holdshort-solana/
+-- server/          zero-dependency Node backend (http, crypto, fs only)
|   +-- coingecko.mjs   CoinGecko Analyst Pro client with TTL cache
|   +-- solana.mjs      Mainnet RPC client (SPL + Token-2022)
|   +-- arbiter.mjs     6-rule deterministic arbiter + SHA-256 black box
|   +-- catalysts.mjs   FAA NAS status + Launch Library 2
|   +-- blinks.mjs      Solana Actions / Blinks v2
|   +-- index.mjs       HTTP server and REST API
+-- public/          Midnight Flight Deck UI (canvas OHLCV, no framework)
+-- tests/           node:test unit tests for all 6 rules
+-- docs/screenshots/  verified live captures
```

MIT License. Copyright (c) 2026 Daniel Ayobamidele Grace (Creative Grace).
