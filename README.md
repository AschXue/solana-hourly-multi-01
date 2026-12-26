[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/AschXue/solana-hourly-multi-01/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/AschXue/solana-hourly-multi-01/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)

# solana-hourly-multi-01

Hourly Solana Trading Bot Challenge (Dec 23) — free make.fun entry, Node 22, standard library only.

Deterministic long-only cross-sectional momentum allocator over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF on the bars-replay/v1 hello/batch/orders protocol. Volatility-normalised EMA/momentum/RSI scores with a mean-reversion brake, softmax concentration in the strongest names, cash when the whole board is in a confirmed downtrend, hysteresis and material-gap rebalancing to keep fees low over the 72-hour window. On top: a causal dip/washout rider (oversold, stretched, stabilising names get a real sleeve, banked at +7%, stopped at -8%), an equity-drawdown guard that de-risks well before the 25% guardrail, pool-depth impact caps on buys, and a trade-count floor so the >=8-trades guardrail clears even on a flat tape. Nothing is fitted to a dev window — the final is unseen hours.

## Run

`node main.ts`

Text entries print the line and write `/output/entry.txt` when an output
directory is mounted; picture entries write `entry.png` there. The hourly
bot speaks the bars-replay line protocol on stdin/stdout.

## Layout

- `main.ts` — the whole entry.
- `LICENSE` — MIT.
