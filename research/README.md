# Research behind Flinch

Flinch grew out of research on short-dated straddles: positions that pay when price moves a lot, either way, within seconds to minutes.
The findings that shaped the product:

- **Volatility clusters, direction doesn't.** Across 4.5 years of Binance one-second data (BTC, ETH, SOL, XRP, Jun 2022 – Dec 2026), the size of the next 30-second move was strongly predictable from the last 1–5 minutes of movement, while its direction was not. A market on *size* is the honest market to offer.
- **Fairness needs a live threshold.** A fixed "moves 0.1%" question is a free lunch in calm hours and a sure loss in chaotic ones. Flinch sets the line from trailing volatility so both sides open near 50%; out of sample the rule hits 50.8% (see `calibrate_threshold.py`).
- **The US equity open is special.** The 09:30 New York window produces the largest short-horizon moves of the day for crypto too. Five-minute rounds that span it are where Flinch should see the most interest.

`calibrate_threshold.py` reproduces the threshold calibration with only the Python standard library.
