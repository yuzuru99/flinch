# Flinch

**Six-minute volatility markets on Solana.** Every round asks one question: *will BTC (or SOL) move at least X%, up or down, in the next six minutes?* Buy **Flinch** if you expect a jolt, **Freeze** if you expect calm. Winning shares pay 1 USDC.

Live app (devnet): https://flinch-taupe.vercel.app · built on the [pm-AMM](https://predict-pm-amm.dev) by PREDICT

---

## Why this exists

Crypto prediction markets today ask about **direction**: up or down in 5 minutes, 15 minutes, an hour. Direction is close to a coin flip, and the hard part of short-term trading is something else: **when will the market move at all?** Liquidations, the US equity open, macro prints and thin weekend books all show up first as bursts of volatility, not as a predictable direction.

Flinch makes that one thing tradable, with a single tap and no options chain to read:

- **Traders** get a clean bet on calm vs chaos, the way options traders buy and sell straddles, without strikes, Greeks or margin.
- **Hedgers** with a position open can buy Flinch as cheap insurance against a sudden wick.
- **Market makers** get a continuous, settled-every-few-minutes signal of what the crowd expects realised volatility to be.

## How a round works

1. The keeper opens a pm-AMM binary market for BTC as soon as the previous round settles (SOL every quarter hour), seeded at **50%** with its own liquidity. A round lasts six minutes: five to trade, then one locked minute.
2. The threshold X is chosen so that Flinch and Freeze are each **~50% likely** at the open, from the last two hours of one-minute volatility:
   `X = 0.59 · σ₁ₘ · √6`, where σ₁ₘ is an EWMA (half-life 30 min) of one-minute log returns.
   The constant was fitted on 30 days of data and checked on the next 30: Flinch won **50.8%** of BTC rounds and **50.8%** of SOL rounds out of sample ([research/calibrate_threshold.py](research/calibrate_threshold.py)).
3. Anyone trades Flinch ⇄ Freeze ⇄ USDC on the pm-AMM, and can **exit** a slip early by selling it back to the pool at the current price (minus the 2% fee): a smaller, known loss instead of riding a losing side to zero.
   **Entries close one minute before the end.** The market's on-chain `end_ts` *is* the entry cutoff and the move is measured until `end_ts + 60 s`, so the pm-AMM itself rejects every swap in the last minute (`MarketExpired`). Nobody, bot or human, can buy into a round once its answer is nearly known, which is what drains a short-dated pool.
   A **price keeper** in the same process trades the pool toward the fair odds implied by the move so far (`P(|m + N(0, σ√τ)| ≥ X)`, with σ taken from the round's own threshold so a fresh round reads exactly 50%), at most 60 USDC per trade and 1,000 per round. When the pool is more than 7 points off it swaps YES↔NO tokens, which is fee-free; it buys with USDC (and pays the protocol's 1% share of the fee) only when the pool is more than 15 points off and those tokens have run out. Without it a quiet pool would sit at the opening 50% while the answer is already obvious. The tokens come from the pool itself: as liquidity decays the LP receives YES/NO residuals, and `claim_lp_residuals` works mid-round. Its trades are excluded from any usage numbers we report.
4. At the end of the round the keeper takes, on **four exchanges (Binance, OKX, Coinbase, Kraken)**, the last trade before the round's first second and before its last second, and settles on the **median of the four moves**. At least three venues must report, so no single exchange that is down, lagging or briefly off-market can decide a round, and USD vs USDT quotes cancel out. The resolve transaction carries a memo with every venue's prices and seconds:
   `flinch:v2|BTC|thr=0.263%|median_move=0.6657%|FLINCH|binance=51621.28@1796393941>51969.2@1796394246;okx=51619.2@1796393941>51976.2@1796394246;coinbase=51535.98@1796393941>51874.81@1796394246;kraken=51548.6@1796393941>51886.2@1796394246`
   so anyone can re-check a result with public HTTP calls.
5. Winners claim 1 USDC per share. The keeper recycles its LP residuals and starts the next round.

## Why the pm-AMM (and not an order book, LMSR or x·y=k)

Short-dated binary markets have one brutal failure mode: as the deadline nears, the outcome becomes almost known, and a constant-liquidity pool gets picked off by whoever sees the last few seconds of price. On a five-minute market that window is a large share of the market's life.

Paradigm's **dynamic pm-AMM** shrinks liquidity as `L_eff = L₀·√(T−t)`, which makes the LP's loss-versus-rebalancing **uniform in time**: the pool doesn't bleed disproportionately in the final seconds, and the withdrawn liquidity is released to the LP continuously. That is exactly the property a rolling five-minute market needs, and it is why Flinch can run a fresh pool every round with a small, fixed seed instead of an order book that would sit empty between rounds.

Other properties Flinch relies on:

- **Always solvent:** every winning share is redeemable for 1 USDC, enforced on-chain.
- **Opens at a fair price:** `initialPriceBps = 5000` plus a threshold calibrated to 50% means the pool starts where the market should be.
- **Creator fee:** half of the 2% swap fee goes to the market creator, which gives Flinch a revenue line from day one.

## What's in this repo

| Path | What it is |
|---|---|
| [`keeper/keeper.cjs`](keeper/keeper.cjs) | Opens rounds, computes thresholds, keeps pool prices at fair odds, settles on the median move of four exchanges with a memo proof, recycles LP funds. Runs as a systemd service. |
| [`keeper/pmmath.cjs`](keeper/pmmath.cjs) | Closed-form pm-AMM math: the USDC needed to move a pool to a target price, and the fair-odds model. |
| [`keeper/test/`](keeper/test) | End-to-end scripts for the trader path: buy Flinch, sell part back, buy Freeze, wait for settlement, claim. |
| [`web/`](web) | Vite + React app: live price trace with the ±X band, countdown, one-tap Flinch/Freeze, positions, sell-back, claim, last-rounds tape, devnet faucet button. Wallets via Wallet Standard (Phantom, Solflare, Backpack). |
| [`web/api/`](web/api) | Public endpoints (Vercel functions, no key, any origin): `/api/vol` volatility feed and fair odds, `/api/rounds` settlement record. |
| [`research/`](research) | Threshold calibration, plus the volatility research Flinch grew out of. |

## Stats and on-chain books

After a round settles and the keeper recycles its liquidity, the keeper reads the market's own transactions and publishes the round's books as a memo:
`flinch:ledger:v1|<market>|BTC|end=…|thr=…|win=F|trades=…|vol=…|kvol=…|keeper=…|t=<wallet8>:<result>,…`
The [Stats page](https://flinch-taupe.vercel.app/#stats) builds calibration, trader leaderboard, keeper results and exchange-agreement charts from those memos with a few `getSignaturesForAddress` calls. No indexer or database.

## Run it

```bash
# web
cd web && npm install && npm run dev
# optional: VITE_RPC_URL=<your RPC>  VITE_KEEPER=<keeper pubkey>  VITE_CLUSTER=devnet|mainnet

# keeper (needs a funded keypair at keeper/secrets/devnet-keeper.json)
cd keeper && npm install && node keeper.cjs
# env: CLUSTER, RPC_URL, ASSETS=BTC,SOL, GAPS=BTC:0,SOL:600, DEPOSIT_USDC=100
```

Devnet uses the pm-AMM's mock USDC; the app's "Get test mUSDC" button calls the pm-AMM faucet.

## Verify a round yourself

1. Open any market in the "Last rounds" tape (links to Solana Explorer) and find the resolve transaction's memo.
2. For each venue it lists, fetch the trade at the named second, e.g. Binance `https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1s&startTime=<sec×1000>&limit=1`, OKX `https://www.okx.com/api/v5/market/history-candles?instId=BTC-USDT&bar=1s&after=<(sec+1)×1000>&limit=1`, Kraken `https://api.kraken.com/0/public/Trades?pair=XBTUSD&since=<sec×10⁹>`.
3. Take the median of the per-venue moves and compare its absolute value with the threshold in the market's name.

## Built during the hackathon

Everything in this repository (keeper, web app, calibration) was written for the Solana *Perps and Prediction Markets* hackathon. The idea comes from earlier, separate research on short-dated straddle pricing (summarised in [`research/`](research)); no code from that work is reused.

## Honest limits

- **Settlement is keeper-run.** The pm-AMM resolves by market authority; Flinch makes that authority a public, deterministic rule (median of four exchanges) with an on-chain memo of its inputs. A signed oracle (Pyth Pro, Switchboard) can be added as a fifth leg.
- **Each round costs ~0.022 SOL of rent** that the program doesn't return today, which sets the cadence.
- **Devnet first.** Mainnet rounds need a funded keeper wallet and real USDC liquidity.

## License

MIT
