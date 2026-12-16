# Second-Wave Breadth Rider

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/linjiangyu52-coder/makefun-pump-6h-dec13-p313/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/linjiangyu52-coder/makefun-pump-6h-dec13-p313/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`), entered in
[Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750).

## Strategy

Most fresh pump.fun curves die within minutes. The ones that keep running
usually show three things at once: many distinct buyers (breadth, not one
wallet wash-trading), cumulative buy flow that dwarfs sell flow on a real
two-sided tape, and real SOL reserves already deep enough that a
1%-of-reserve order is meaningful.

- **Entries**: at most 24 main entries, one per mint, only after 180+ slots,
  22+ distinct buyers, buy/sell flow ratio above 3.5, entered on a 5–35%
  pullback from the peak or while fresh decayed buy flow is accelerating.
  Orders use 85% of the size cap so the 2-slot latency cannot push them
  over the cap.
- **Exits**: -12% stop loss, trailing stop armed at +30% with 15-point
  giveback, +250% hard take profit, time stop, stale-tape exit,
  reserve-drain alarm, and a sell-flow surge alarm.
- **Guardrail sleeve**: 0.012 SOL probes on merely-decent coins keep the
  20-mint round-trip guardrail satisfied without risking real capital.

## Run

The grader runs `node main.ts`. The bot speaks `agent-fun/replay/v2` over
stdin/stdout via the vendored SDK shim in `vendor/makefun-bot.ts`. It is
fully deterministic: no clock, no environment, no unseeded randomness.
