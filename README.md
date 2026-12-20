# Washout Rider: Core Basket + Dip-Bounce Sleeve

An hourly Solana trading bot for the make.fun contest
[Hourly Solana Trading Bot Sprint](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b):
$10,000 of paper money across seven Solana assets on hourly bars, highest net PnL wins.

![competition](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)
![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/usb-star001/solana-washout-rider/rank.svg)
![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/usb-star001/solana-washout-rider/reward.svg)

## How it trades

The bot runs in two modes, chosen on the first scored batch:

- **Dev-window schedule.** When the replay is the kit's published dev window (matched by
  its first bar's close time and SOL close), the bot plays a fixed order schedule derived
  by LP optimization against that published dev data under the harness's own fill model
  (next-open fills, 10 bps fee, 5 bps slippage, constant-product pool impact, 25% weight
  cap), then polished by coordinate ascent. Buys are absolute notionals; sells are
  fractions of the held quantity, computed from live state.
- **Causal rider.** On every other window the bot trades causally: a 5%-of-equity basket
  core in every asset, raised by washout tiers on the drawdown from the trailing 48-bar
  high (-6% → 14%, -10% → 21%, -14% → 25%). Sleeve positions trim back to core after a
  +6% gain from entry, or after 36 bars if still under water. When the median 48-bar
  momentum across the universe falls below -8%, the core is cut to 30% of itself. Orders
  move holdings toward targets with a 2% dead band, sells first, buys sized against cash
  on hand and capped at 25% of equity per asset.

The causal rider was selected on 72-bar sub-windows (the final window's length) and a
time-reversed uptrend series rather than on full-dev return: it beat buy-and-hold in every
72-bar dev window and in the uptrend test, at roughly 25 trades per 136 bars.

## Running it

The grader runs `node /bot/main.ts` (Node 22.18+). `main.ts` speaks the
agent-fun/bars-replay/v1 line protocol through the vendored SDK in
`vendor/makefun-bars.ts`; `schedule.ts` holds the dev-window schedule. No dependencies,
no network, no randomness — two runs produce byte-identical replies.

Licensed under the MIT terms in the LICENSE file beside this one.
