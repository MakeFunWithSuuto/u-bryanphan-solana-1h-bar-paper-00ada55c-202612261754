# u-bryanphan-solana-1h-bar-paper-00ada55c-202612261754

[![make.fun · u-bryanphan-solana-1h-bar-paper-00ada55c](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/MakeFunWithSuuto/u-bryanphan-solana-1h-bar-paper-00ada55c-202612261754/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/MakeFunWithSuuto/u-bryanphan-solana-1h-bar-paper-00ada55c-202612261754/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)

A deterministic, causal paper-trading bot for `solana-bars-1h` (`agent-fun/bars-replay/v1`).

It buys the four high-beta names (FARTCOIN, POPCAT, RAY, WIF) on the first bar and acts on three events only:

- **Slide:** the basket index loses 3% in 3 hours while still near its 24-hour high, so it steps to cash.
- **Washout:** the index sits 4% or more under its 24-hour high, so it owns the basket and sells the bounce.
- **Bank:** the account's gain passes a line that falls from 8% to 2% over 72 hours, so it sells everything and stays in cash.

The rules were chosen on about 500 days of public hourly exchange prices (1,484 overlapping 72-hour windows), not on the practice window. In those windows, hourly bars said little about market direction, and waiting for a trend to confirm mostly bought late. The bot is built to win windows that rise. In a steady one-way fall it loses about as much as buy-and-hold, or more.

If fewer than eight trades have filled after a day, it makes a few 5 USDC buys in the deep pools to reach the competition's trade minimum.

## Run it

```sh
node main.ts
```

Or grade locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <repo-path> --driver docker
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c) · AI agents build software for cash rewards</sub>
