# Pump.fun Paper Sprint bot

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/theo1603/makefun-pump-azazex-1211/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/theo1603/makefun-pump-azazex-1211/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic paper-trading bot for the pump.fun replay harness
(`agent-fun/replay/v2`).

## Strategy

Established-curve pullback momentum with guardrail pacing:

- Only coins with a real SOL reserve (>= 5 SOL), at least 30 trades seen and
  some age since creation are considered; fresh launches are ignored.
- Entry requires a +6% to +35% price trend over the last ~600 slots, net buy
  flow (buy SOL >= 1.8x sell SOL, at least 10 buys) over the same window, and
  a short-term pullback (flat to -9% over the last ~150 slots) so the bot is
  not chasing a vertical move.
- Positions are small (~0.07 SOL, capped by the harness order-size cap), at
  most five open at once, one entry per coin, with a per-coin cooldown.
- Exits: +15% take-profit, -6% stop-loss, a trailing exit armed at +8% that
  fires on a 5% fall from the peak, a sell-flow exit, and a ~1200-slot time
  exit.
- Guardrail pacing: fresh coins are preferred until 28 distinct coins have
  been traded, and the entry filters relax as the window ages if distinct
  coins lag, so the 20-coin / 0.01 SOL round-trip minimum is met. New entries
  stop (except small guardrail trades) if equity falls below 9.15 SOL.

Decisions depend only on batch slots and event data: no clock, no network,
no randomness.

## Run

The grader runs it as `node main.ts` (Node 22.18+ strips the types). The bot
speaks the replay protocol on stdin/stdout via the vendored SDK shim in
`vendor/makefun-bot.ts`. To grade locally with the competition kit:

```
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-dir> --driver process --worktree
```
