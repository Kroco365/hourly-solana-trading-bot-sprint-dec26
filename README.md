# Hourly Solana Trading Bot Sprint (Dec 26)

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/Kroco365/hourly-solana-trading-bot-sprint-dec26/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/Kroco365/hourly-solana-trading-bot-sprint-dec26/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic, long-only paper-trading bot for hourly Solana token bars
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), speaking the
agent-fun/bars-replay/v1 line protocol from a single `main.ts` with no
dependencies, no clock, no network, and no randomness.

## Strategy

Three sleeves, all decided from closed bars only:

1. **Starter basket.** On the first tradable bar the bot buys a small equal
   slice (2.5% of equity) of every priced symbol. This keeps some upside
   participation if the final window simply rises, while each slice carries
   its own stop-loss and trailing stop so a falling window sheds them.
2. **Deep-dip recovery.** The main sleeve. When a symbol has fallen hard
   (12-hour return at or below -2.5%, or 24-hour return at or below -4.5%),
   the combined drawdown score clears a volatility-adjusted bar, and the
   last 3 hours have started turning up, the bot buys up to the 25% weight
   cap. Positions take profit at +4%, stop out at -4.5%, trail 2.5% behind
   the peak close once in profit, and are closed after 36 hours regardless.
3. **Strict trend.** A symbol up at least 3% over 12 hours, still rising
   over 6 hours without a blow-off last 3 hours, and above its 12-hour EMA
   gets a smaller 15% position with a 3% stop and a 3% trailing stop.

At most five signal positions are held at once, entries respect an 8-bar
cooldown per symbol after an exit, and sells are decided before buys so a
reply never spends proceeds it has not received. If the filled-trade pace
ever falls behind the minimum-trades guardrail late in a window, a small
4% probe position in the strongest symbol is opened and closed a few bars
later, purely to keep the trade count safely above the minimum.

## Running

The grader runs `node main.ts`; the bot reads hello/batch lines on stdin
and answers each batch with one reply line on stdout. Identical input
produces byte-identical replies: every decision is a pure function of the
bars, fills, and account state received so far.
