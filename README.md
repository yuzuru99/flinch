# Flinch

**Five-minute volatility markets on Solana.** Every round asks one question: *will BTC (or SOL) move at least X%, up or down, in the next five minutes?* Buy **Flinch** if you expect a jolt, **Freeze** if you expect calm. Winning shares pay 1 USDC.

Live app (devnet): https://flinch.vercel.app · built on the [pm-AMM](https://predict-pm-amm.dev) by PREDICT

---

## Why this exists

Crypto prediction markets today ask about **direction**: up or down in 5 minutes, 15 minutes, an hour. Direction is close to a coin flip, and the hard part of short-term trading is something else: **when will the market move at all?** Liquidations, the US equity open, macro prints and thin weekend books all show up first as bursts of volatility, not as a predictable direction.

Flinch makes that one thing tradable, with a single tap and no options chain to read:

- **Traders** get a clean bet on calm vs chaos, the way options traders buy and sell straddles, without strikes, Greeks or margin.
- **Hedgers** with a position open can buy Flinch as cheap insurance against a sudden wick.
- **Market makers** get a continuous, settled-every-five-minutes signal of what the crowd expects realised volatility to be.

## How a round works

1. The keeper opens a pm-AMM binary market every five minutes for BTC (every fifteen for SOL), seeded at **50%** with its own liquidity.
2. The threshold X is chosen so that Flinch and Freeze are each **~50% likely** at the open, from the last two hours of one-minute volatility:
   `X = 0.59 · σ₁ₘ · √5`, where σ₁ₘ is an EWMA (half-life 30 min) of one-minute log returns.
   The constant was fitted on 30 days of data and checked on the next 30: Flinch won **50.8%** of BTC rounds and **50.8%** of SOL rounds out of sample ([research/calibrate_threshold.py](research/calibrate_threshold.py)).
3. Anyone trades Flinch ⇄ Freeze ⇄ USDC on the pm-AMM until the deadline, and can exit early by selling back to the pool.
4. At the deadline the keeper reads the **last Binance spot trade before the start second and before the end second** (public 1-second klines), and resolves the market. The resolve transaction carries a memo with both prices and their exact seconds:
   `flinch:v1|SOL|thr=0.321%|src=binance-1s|start=66.33@1796391495|end=66.6@1796391799|move=0.4071%|FLINCH`
   so anyone can re-check a result with one public HTTP call.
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
| [`keeper/keeper.cjs`](keeper/keeper.cjs) | Opens rounds, computes thresholds, settles from Binance prices with a memo proof, recycles LP funds. Runs as a systemd service. |
| [`keeper/test/`](keeper/test) | End-to-end scripts for the trader path: buy Flinch, sell part back, buy Freeze, wait for settlement, claim. |
| [`web/`](web) | Vite + React app: live price trace with the ±X band, countdown, one-tap Flinch/Freeze, positions, sell-back, claim, last-rounds tape, devnet faucet button. Wallets via Wallet Standard (Phantom, Solflare, Backpack). |
| [`research/`](research) | Threshold calibration, plus the volatility research Flinch grew out of. |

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
2. Fetch the two seconds it names, e.g. `https://data-api.binance.vision/api/v3/klines?symbol=SOLUSDT&interval=1s&startTime=1796391494000&limit=1` (the close of the second before `start`).
3. Compare `|end/start − 1|` with the threshold in the market's name.

## Built during the hackathon

Everything in this repository (keeper, web app, calibration) was written for the Solana *Perps and Prediction Markets* hackathon. The idea comes from earlier, separate research on short-dated straddle pricing (summarised in [`research/`](research)); no code from that work is reused.

## Honest limits

- **Settlement is keeper-run.** The pm-AMM resolves by market authority; Flinch makes that authority a public, deterministic rule with an on-chain memo of its inputs. A Pyth Pro or Switchboard feed can replace the Binance reference later.
- **Each round costs ~0.022 SOL of rent** that the program doesn't return today, which sets the cadence.
- **Devnet first.** Mainnet rounds need a funded keeper wallet and real USDC liquidity.

## License

MIT
