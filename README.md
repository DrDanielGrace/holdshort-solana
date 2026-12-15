# HoldShort-SOL
### Aerospace Tokenized-Stock Flight Deck & Pre-Trade Safety Arbiter on Solana

**Live Demo:** https://hackathon.creativegrace.tech/holdshort-sol/
**Track:** CoinGecko × Superteam "Long Tail" Hackathon — **Trading & Financial Markets**
© 2026 Daniel Ayobamidele Grace (Creative Grace) — MIT License

HoldShort-SOL solves a real, verified Solana trading hazard: 9 major aerospace & space
stocks (SpaceX, Rocket Lab, Boeing, Lockheed Martin, GE Aerospace, Honeywell, Palantir,
AST SpaceMobile, Intuitive Machines) now trade 24/7 on Solana across **multiple competing
issuers** (xStocks, Ondo, Backpack Securities, Securitize) and DEXes — and traders get hurt
by wide cross-issuer spreads, fake lookalike tickers, depegged dead pools, and event-driven
FOMO around launch scrubs and FAA ground stops.

Before any execution, the **6-Rule Deterministic Hold-Short Arbiter** verifies the exact
SPL / Token-2022 mint against CoinGecko's registry, gates liquidity depth, computes balanced-pool
price impact + safe clip size, detects cross-issuer depegs (such as the live `$21.53` vs
`~$60` `RKLBon` trap), vetoes stale or zero-volume pools, and enforces honest catalyst
discipline. Every decision is sealed into a **SHA-256 hash-chained black-box ledger**, and
the paper-trading journal benchmarks every trade **vs simply doing nothing**.

## Screenshots

### Desktop Flight Deck — 48h OHLCV Chart, Cross-Issuer Matrix & Pre-Trade Check
![HoldShort-SOL Desktop Flight Deck](docs/screenshots/flight-deck.png)

### Live 64% Depeg Trap Caught (`RKLBon` `$21.53` vs `~$60` Reference)
![HoldShort-SOL RKLBon Depeg Veto](docs/screenshots/depeg.png)

### Live Aviation & Space Catalysts, Paper vs Do-Nothing Benchmark & SHA-256 Black Box
![HoldShort-SOL Catalysts and Black Box](docs/screenshots/catalysts-blackbox.png)

### Responsive Mobile Flight Deck (390px)
![HoldShort-SOL Mobile Flight Deck](docs/screenshots/mobile.png)

## Setup (60 seconds)

Requires **Node.js `>=20.20`** — zero external npm dependencies (no `npm install` needed).

```bash
cp .env.example .env        # add your CoinGecko key (optional — public fallback works)
npm start                   # pure Node.js built-ins, zero dependencies
# open http://localhost:8094
npm test                    # 29 deterministic arbiter, ledger & HTTP tests
npm run smoke               # live end-to-end verification suite
```

`.env.example` (never commit `.env` — it is gitignored):

```env
COINGECKO_API_KEY=
COINGECKO_API_BASE=https://pro-api.coingecko.com/api/v3
SOLANA_RPC_URL=https://api.mainnet-beta.solana.com
PORT=8094
PUBLIC_BASE_URL=http://localhost:8094
```

## How CoinGecko API is used

| # | Endpoint | What HoldShort-SOL uses it for |
|---|---|---|
| 1 | `GET /rwas/markets?asset_type=stock&per_page=250` | Aggregated reference price, market cap, 24h volume/change per tokenized stock (`tokenized_market_data.*`) — the depeg reference for Rule 4 |
| 2 | `GET /rwas/{id}?tokens=true` | **Verified Solana SPL / Token-2022 mint registry** per issuer (`tokens[].platforms.solana` + `issuer_details.name`) — the anti-lookalike root of trust for Rule 1 |
| 3 | `GET /onchain/simple/networks/solana/token_price/{mints}` | Bulk live on-chain Solana prices, 24h volume, total reserve USD for every verified mint — powers cross-issuer spread detection |
| 4 | `GET /onchain/networks/solana/tokens/{mint}/pools` | Top Solana DEX pools per mint (reserve depth, price, 24h volume, DEX, base/quote orientation) — inputs to depth, slippage and staleness gates |
| 5 | `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour` | 48 real hourly candles → retina canvas candlestick chart with hover crosshair + realized annualized volatility |

Every figure on screen cites its exact endpoint family in the Black-Box & Provenance card;
missing upstream data renders as `—`, never fabricated. Caching: 45s prices/pools,
300s mint registry, 120s OHLCV with stale-while-revalidate graceful degradation.

## How Solana is used

- **Mainnet RPC Token-2022 mint audit** — `getAccountInfo` (`jsonParsed`) on every verified
  mint: live on-chain supply, decimals, mint/freeze authority status, and SPL vs Token-2022
  program detection. Regulated issuers retaining freeze authority are transparently flagged
  as `INFO_REGULATED_ISSUER` — a documented RWA trait, not a scam flag.
- **Phantom / Solflare wallet connect** — real `getBalance` + `getTokenAccountsByOwner`
  across both the SPL Token program and Token-2022, so connected wallets show live SOL,
  USDC and aerospace RWA balances. No extension? Inspect any live Solana Mainnet address instead.
- **Solana Actions / Blinks v2** — `/actions.json` manifest plus `GET/POST/OPTIONS /api/actions/guard`
  returning spec-compliant Action cards with `X-Action-Version: 2.2` and `X-Blockchain-Ids`
  headers, interactive preset amounts, CORS preflight, and deterministic attestation memos.
- **Verified-mint Jupiter routing** — execution links always use the CoinGecko-verified mint
  (`https://jup.ag/swap/<USDC>-<verified_mint>`), never a search-result ticker.

## The 6 deterministic Hold-Short rules

1. **MINT_AUDIT** — verified mint pinning + live Mainnet RPC audit; unverified lookalikes → `VETO_UNVERIFIED_MINT`
2. **DEPTH_GATE** — pool reserve ≥ $25k and order ≤ 5% of reserve (warn at 1.5%); missing depth blocks clearance
3. **SLIPPAGE_GATE** — balanced-pool constant-product impact estimate + DEX fee vs tolerance, with max safe clip size
4. **DEPEG_GATE** — pool vs CoinGecko reference divergence (veto > 250 bps) + safer-venue comparison
5. **STALENESS_GATE** — missing price or < $1k 24h volume → dead pool veto
6. **CATALYST_DISCIPLINE** — live FAA NAS ground stops/delays + Launch Library 2 upcoming launches, with explicit `Insufficient evidence` honesty (correlation ≠ causation)

Verdicts: `CLEARED_TO_EXECUTE` / `CAUTION_REVIEW_ROUTE` / `HOLD_SHORT_VETO`.

## Architecture

```
server/   pure Node.js >=20.20 ESM, zero external dependencies
  index.mjs      REST API + static host (relative ./api paths — proxy-safe under /holdshort-sol/)
  coingecko.mjs  Analyst Pro client (TTL cache + provenance telemetry + public fallback)
  arbiter.mjs    deterministic 6-rule engine + SHA-256 black box + do-nothing benchmark
  solana.mjs     Mainnet JSON-RPC (mint audit, wallet balances, SPL + Token-2022)
  catalysts.mjs  Launch Library 2 (with unthrottled fallback) + FAA NAS XML status
  blinks.mjs     Solana Actions / Blinks v2
  roster.mjs     9 verified aerospace RWAs
  env.mjs        .env loader (never logs secrets)
public/   Midnight Flight Deck UI (retina canvas OHLCV + crosshair, multi-issuer matrix, arbiter panel)
tests/    29 node:test unit & HTTP tests
scripts/  live end-to-end smoke suite
deploy/   hardened systemd unit file
```

---

**Data by [CoinGecko API](https://www.coingecko.com/en/api)** — prices, verified mints, pools and candles.
Operational catalysts: Launch Library 2 (thespacedevs.com) + FAA NAS Status. Paper trading only — not financial advice.
