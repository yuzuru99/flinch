# Flinch

**Bet on calm or chaos, on Solana.** Every bet asks one question: *will BTC, ETH or SOL move at least X%, up or down, within the next N minutes?* **Flinch** wins if it moves the line or more; **Freeze** wins if it stays inside. Challenge a friend with a link, or open the bet to anyone. Every pot is the players' money.

Live app (devnet): https://flinch-taupe.vercel.app · built on the [pm-AMM](https://predict-pm-amm.dev) by PREDICT

---

## Why this exists

Crypto prediction markets today ask about **direction**: up or down in 5 minutes, 15 minutes, an hour. Direction is close to a coin flip, and the hard part of short-term trading is something else: **when will the market move at all?** Liquidations, the US equity open, macro prints and thin weekend books all show up first as bursts of volatility, not as a predictable direction.

Flinch makes that one thing something you can bet on with a friend, with no options chain to read:

- **Traders** get a clean bet on calm vs chaos, the way options traders buy and sell straddles, without strikes, Greeks or margin.
- **Hedgers** with a position open can buy Flinch as cheap insurance against a sudden wick.
- **Communities** get a shareable challenge: one link, two sides, settled in minutes with a public proof.

## How a bet works

1. **A player opens it.** Pick a coin, a window (5 to 60 minutes), a start time (2 minutes to a day) and a line. The form suggests the line that is a coin flip over that window right now, `X = 0.59 · σ₁ₘ · √minutes` from an EWMA of one-minute volatility (fitted on 30 days, checked out of sample on the next 30: Flinch won **50.8%** of BTC and SOL windows, [research/calibrate_threshold.py](research/calibrate_threshold.py)). The creator stakes a side. One transaction creates a pm-AMM **Bet Vault** whose resolver is Flinch, stakes, pays the 1% app fee and sends a **0.03 SOL launch deposit** that covers the vault and market rent.
2. **Someone takes the other side.** Share the link. A bet can be open to anyone or locked to one wallet (the vault's on-chain allowlist rejects everyone else). More stakes can come in on either side until the start time.
3. **At the start time Flinch launches it** (`launch_bet_vault`, paid from the deposit) and the window begins. If one side is empty or the pot is below the minimum, it never starts: every stake is refunded 1:1 (`refund_bet`) and Flinch sends the deposit back to the creator with a `flinch:deposit-refund|vault|reason` memo. If Flinch misses the launch, the creator can start it from the bet page and gets the deposit back too.
4. **The move is measured on four exchanges.** At the end of the window Flinch takes, on Binance, OKX, Coinbase and Kraken, the last trade before the window's first second and before its last second, and settles on the **median of the four moves**. At least three must report, so no single exchange that is down, lagging or off-market can decide a bet. The resolve transaction carries a memo with every price and second:
   `flinch:v4|<vault>|<market>|BTC|move|thr=0.150%|win=<start>-<end>|median=-0.5705%|FLINCH|binance=p0@s0>p1@s1;okx=…;coinbase=…;kraken=…`
5. **Winners split the pot.** Flinch resolves through the vault (`resolve_bet_vault`) and settles it (`settle_bet_vault`, permissionless). Each winner claims `pot × stake / winning side total` (`claim_bet`); losers close their stake account to get its rent back. The pot is never touched: the vault launches with `lp_bps = 0`, so 5 + 5 staked pays 10.
6. **If Flinch never resolves**, anyone can void the vault an hour after the window ends (`void_bet_vault`) and every stake comes back. The worst case for a player is getting their money back, not losing it to an operator.

**Share it anywhere: every bet is a Blink.** A bet's link (`/b/<vault>`) is also a Solana Action ([`web/api/actions/bet.js`](web/api/actions/bet.js), mapped by [`actions.json`](web/public/actions.json)). In a Blink-enabled wallet or extension, on X or on dial.to, people see the question and the pot and take a side right there; the Action builds the stake transaction for their wallet. A 1v1 challenge refuses every wallet but the invited one.

**Don't trust the resolver, check it.** "Verify it yourself" on a settled bet makes the viewer's browser ask Binance, OKX, Coinbase and Kraken directly for the seconds in the memo ([`web/src/lib/verify.ts`](web/src/lib/verify.ts)): each venue's 1-second candle or last trade must match the memo's price (Coinbase, which has no per-second history, must have it inside that minute's range), then the median and the outcome are recomputed and compared with the chain.

**Who pays for what.** Players fund every pot. Each bet costs about 0.032 SOL of Solana rent that the pm-AMM never returns (85% of it is the two Metaplex metadata accounts the launch creates for the YES/NO tokens; their update authority is the market PDA, so no one outside the program can close or shrink them). Flinch keeps that cost as low as it can from outside the program: the creator's 0.03 SOL deposit pays the launch; in a 1v1 the invited player pays the creator back half (0.015 SOL) in the same transaction that accepts; after settlement Flinch sends the creator half of the app fees that bet actually paid, in SOL, up to the whole deposit (`flinch:rent-rebate` memo), so bets of about $340 or more cost no rent at all; and the bet form points to an open bet with the same coin and window, which a new player can join without any deposit. Flinch never pays out more than a bet brought in, never seeds liquidity and never runs a faucet on mainnet; the same program and code run on devnet and mainnet (the pm-AMM's devnet and mainnet bytecode are identical).

## Why the pm-AMM

The pm-AMM's **Bet Vaults** ("winner takes the pot, the pot is the liquidity") are a parimutuel pot with escrow, an allowlist, a resolver role, refunds and a void path, all enforced on-chain. That is exactly a peer-to-peer bet without a counterparty holding the money:

- **Custody stays on-chain.** Stakes sit in the vault; Flinch can only launch, resolve and settle, never withdraw.
- **Refund and void are built in**, so a missing opponent or a missing resolver both end with stakes returned.
- **Why `lp_bps = 0` (no trading against the pot).** Opening the pot for live trading would make the stakers the pool's liquidity provider against traders who watch the price. [`research/pot_as_liquidity.cjs`](research/pot_as_liquidity.cjs) simulates it on the pm-AMM curve with a trader who moves the pool to the fair probability whenever the edge beats the 2% fee, crediting every fee to the pot: the pot ends at **80%** of the stakes on a 5-minute bet, and **88–91%** even with trading closed a minute early (control without trading: 100%). The dynamic pm-AMM spreads that loss evenly in time, but it doesn't remove it; on short, public-price questions the stakers would pay for it. Flinch keeps the pot whole and uses the vault for what it does best.
- **The launched market is a real pm-AMM market** (dynamic `L_eff = L₀·√(T−t)`), so a bet's pot is visible on-chain as a priced Flinch/Freeze market for its whole window.

## What's in this repo

| Path | What it is |
|---|---|
| [`keeper/resolver.cjs`](keeper/resolver.cjs) | The resolver: finds Bet Vaults whose resolver is Flinch, launches them at the start time (or refunds the deposit when they can't start), resolves from the four-exchange median with the v4 memo, settles. Runs as a systemd service. `READ_ONLY=1` dry-runs against any cluster. |
| [`keeper/venues.cjs`](keeper/venues.cjs) | Last-trade-before-second lookups on Binance, OKX, Coinbase and Kraken, and the median. |
| [`keeper/test/`](keeper/test) | End-to-end scripts: full bet flow, allowlist and void, creator launch, mainnet read-only probe. |
| [`web/e2e/`](web/e2e) | Browser end-to-end runs against the live site with two wallets: 1v1 via link (desktop + phone), no taker → refund, resolver offline → "Start it now" and "Cancel and refund", Blink stake. |
| [`web/`](web) | Vite + React app: open a bet, share the link, take a side, live price trace with the ±X band, claim, refund, start-it-now and void buttons, per-bet proof table, Stats page. Wallets via Wallet Standard (Phantom, Solflare, Backpack). |
| [`web/api/`](web/api) | Public endpoints (Vercel functions, no key, any origin): `/api/actions/bet` the Solana Action for every bet, `/api/vol` volatility and suggested lines, `/api/rounds?kind=bet` settlement record. |
| [`research/`](research) | Line calibration, plus the volatility research Flinch grew out of. |
| [`keeper/keeper.cjs`](keeper/keeper.cjs) | The retired v1 keeper (house-funded six-minute rounds), kept for its history on the Stats page. |

## Run it

```bash
# web
cd web && npm install && npm run dev
# optional: VITE_RPC_URL=<your RPC>  VITE_KEEPER=<resolver pubkey>  VITE_CLUSTER=devnet|mainnet

# resolver (a keypair with a little SOL at keeper/secrets/devnet-keeper.json)
cd keeper && npm install && node resolver.cjs
# env: CLUSTER=devnet|mainnet, RPC_URL, KEYPAIR, READ_ONLY=1, DEPOSIT_SOL=0.03
```

Devnet uses the pm-AMM's mock USDC; the app's "Get test mUSDC" button calls the pm-AMM faucet. On mainnet the same code uses USDC.

## Verify a bet yourself

1. Open the bet page: "How it settled" lists every exchange's start and end trade with its second, and links the resolve transaction.
2. For each venue, fetch the trade at the named second, e.g. Binance `https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1s&startTime=<sec×1000>&limit=1`, OKX `https://www.okx.com/api/v5/market/history-candles?instId=BTC-USDT&bar=1s&after=<(sec+1)×1000>&limit=1`, Kraken `https://api.kraken.com/0/public/Trades?pair=XBTUSD&since=<sec×10⁹>`.
3. Take the median of the per-venue moves and compare its absolute value with the line in the vault's name (`Flinch BTC 0.150% 5m`).

## Built during the hackathon

Everything in this repository (resolver, web app, calibration) was written for the Solana *Perps and Prediction Markets* hackathon. The idea comes from earlier, separate research on short-dated straddle pricing (summarised in [`research/`](research)); no code from that work is reused.

## Honest limits

- **The resolver is trusted to report, not to hold money.** It can't take stakes, and a wrong result would be visible in its own memo against public exchange data. A signed oracle (Pyth Pro, Switchboard) can be added as a fifth leg; anyone can also run their own resolver and set it on their own vaults.
- **Each bet costs ~0.032 SOL of rent** (vault + market) that the pm-AMM doesn't return. The split, the rebate and joining open bets bring a player's share down (a 1v1 at 40 a side: creator about 0.008 SOL, opponent 0.015), but small bets stay relatively expensive until the pm-AMM can close a settled market's accounts or launch a bet without token metadata; that is our main request to PREDICT.
- **Move bets only.** "Above/below a price" bets would need one reference price across venues that quote USD and USDT (about 0.2% apart); a move is the same on all four, so v2 only offers moves.
- **The deposit passes through the resolver's wallet** for the minutes until launch; if the bet can't start it is sent back with a memo.

## License

MIT
