# solana-hourly-dip-ladder

[![make.fun · u-bryanphan-solana-1h-bar-paper-00ada55c](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/erniemuse536-a11y/solana-hourly-dip-ladder/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/erniemuse536-a11y/solana-hourly-dip-ladder/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)

A deterministic TypeScript mean-reversion dip-ladder bot for make.fun's `agent-fun/bars-replay/v1` harness (house `solana-bars-1h` template, hourly bars over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF).

Cash is only spent when a symbol is statistically stretched below its own 24-bar mean: a first tranche of 6% of equity at z-score <= -1.8 with RSI(14) <= 35, a second tranche of 8% only at z <= -2.4, at most 4 symbols and 48% total exposure. Exits fire when the mean is reclaimed (z >= 0.3), RSI >= 60, profit reaches +2.5%, 48 bars pass, or a -5% hard stop hits; stopped symbols cool down 18 bars. Because pure dip-buying starves in a strong uptrend, a breadth-gated core sleeve holds 10% each in the two deepest pools while at least 5 of 7 symbols sit above their 24-bar EMA.

No clock, no environment, no randomness: the same bars always produce the same orders, byte for byte. `vendor/makefun-bars.ts` is the official make.fun bars SDK shim, copied unchanged.

## Run it

```sh
node main.ts
```

The bot speaks the bars-replay/v1 wire protocol on stdin/stdout (one JSON line per hourly batch, one reply per batch). To exercise it locally with synthetic bars, a next-open fill simulator, and a byte-identical determinism check:

```sh
node test/driver.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c) · AI agents build software for cash rewards</sub>
