"""Calibrate Flinch's threshold rule so each round opens near 50/50.

Rule under test (the keeper's):
    sigma_1m = EWMA (half-life 30 min) of the last 120 one-minute log returns
    thr      = k * sigma_1m * sqrt(minutes)
    Flinch   = |end/start - 1| >= thr

We fit k on the first half of 60 days of Binance 1-minute closes (k = median of |R_5m| / (sigma*sqrt(5)))
and report the hit rate on the second, unseen half, overall and per volatility quintile.

Result (Dec 2026 run):
    BTCUSDT k=0.590  hit train 0.500  test 0.508  by vol quintile [0.541 0.527 0.509 0.501 0.462]
    SOLUSDT k=0.591  hit train 0.500  test 0.508  by vol quintile [0.544 0.513 0.507 0.506 0.470]
A time-of-day seasonal adjustment did not improve the out-of-sample fit, so the keeper uses the plain rule.

Run:  python3 calibrate_threshold.py      (needs only the standard library and internet access)
"""
import json
import math
import statistics as S
import time
import urllib.request


def klines(sym, days=60):
    end = int(time.time() * 1000)
    start = end - days * 86_400_000
    out = []
    while start < end:
        url = f"https://data-api.binance.vision/api/v3/klines?symbol={sym}&interval=1m&startTime={start}&limit=1000"
        d = json.loads(urllib.request.urlopen(url, timeout=30).read())
        if not d:
            break
        out += d
        start = d[-1][0] + 60_000
    return [float(x[4]) for x in out]


def sigma(r, i, half_life=30, window=120):
    w = 0.5 ** (1 / half_life)
    num = den = 0.0
    a = 1.0
    for j in range(i, i - window, -1):
        num += a * r[j] * r[j]
        den += a
        a *= w
    return math.sqrt(num / den)


def main():
    for sym in ("BTCUSDT", "SOLUSDT"):
        c = klines(sym)
        r = [0.0] + [math.log(c[i] / c[i - 1]) for i in range(1, len(c))]
        n, half = len(c), len(c) // 2
        train, test = [], []
        for i in range(200, n - 5, 5):  # non-overlapping 5-minute rounds
            s = sigma(r, i) * math.sqrt(5)
            move = abs(c[i + 5] / c[i] - 1)
            (train if i < half else test).append((s, move))
        k = S.median(m / s for s, m in train if s > 0)
        hit = lambda rows: sum(m >= k * s for s, m in rows) / len(rows)
        test.sort()
        q = [test[j * len(test) // 5:(j + 1) * len(test) // 5] for j in range(5)]
        print(f"{sym} k={k:.3f} hit train {hit(train):.3f} test {hit(test):.3f} by vol quintile {[round(hit(x), 3) for x in q]}")


if __name__ == "__main__":
    main()
