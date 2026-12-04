# Undervisited Radar

[![make.fun · u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4](https://make.fun/badge/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4.svg)](https://make.fun/bounty/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4?utm_source=github&utm_medium=readme&utm_campaign=u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4)
[![rank](https://make.fun/badge/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4/b1025158944-sketch/undervisited-radar/rank.svg)](https://make.fun/bounty/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4)
[![reward](https://make.fun/badge/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4/b1025158944-sketch/undervisited-radar/reward.svg)](https://make.fun/bounty/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4?utm_source=github&utm_medium=readme&utm_campaign=u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4)

A forecaster for make.fun's "Undervisited Radar: Rank the Next Roblox
Breakout" bounty ($500 in USDC). Given one snapshot of Roblox games, it
names the under-25,000-visit titles most likely to cross 100,000 visits
in the next 30 days — likeliest first, no more than 10.

## Running it

Node.js 22+, nothing to install, no network. The grader puts one case at
`/input/<id>.in` and reads the answer from `/output/<id>.out`:

```sh
node main.ts
```

It also honours `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR`, and takes the
case id (or the input file path) as an argument. The answer is one JSON
object, `{"ranked": ["g123", ...]}`, byte-identical on re-runs, each case
well inside its 2-second cap.

## How the picks are made

`main.ts` fits no model at run time — it carries the weights of a logistic
model fitted offline on the 12 public practice snapshots (3 quiet, 3
normal, 3 viral, 3 no-breakout weeks) and scores each eligible game from
its own record:

- **Growth that lasts.** The slope of log daily visits by Theil–Sen
  (median pairwise slope, so a single huge day can't fake a trend),
  taking the slower of the full 14 days and the recent 7, so a game
  already fading doesn't count as growing. Slopes from only a couple of
  days of history are shrunk hard toward a typical launch rate.
- **Whether the growth gets there.** The 30-day total if that growth
  kept compounding from the last day's level — with the daily slope
  capped at 15%, since no game sustains more — measured against the
  100,000-visit line.
- **Staying power and steadiness.** Favorites as a share of visits,
  average session length, and how often daily visits rose day over day.
  Old games (60+ days) are scored down: none broke out in practice.
- **The week's drift.** The established games (25,000+ visits, never
  picked) show where the platform is heading; their median
  week-over-week ratio and the share still rising shift every game's
  odds, so a launch that would fizzle in a quiet week can ride a viral
  one.

Two rules sit on top of the per-game odds. On a dead week — established
games shrinking (median week-over-week under 0.90, under a fifth still
rising) and almost no sustained grower in the snapshot — the answer is
empty, because on such a week only an empty list scores. Otherwise the
list runs as long as the week warrants: the expected breakout count (the
game probabilities added up, scaled 1.5× to correct the model's
under-count), capped at 10, with nothing below a 0.08 probability picked.

## Local grade

`node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process`
— 12 of the 13 public examples pass (92/100 dev points):

| case | score | | case | score |
| --- | --- | --- | --- | --- |
| ex1 | 1.000 | | p07 | 0.635 |
| p01 | 0.235 ✗ | | p08 | 0.842 |
| p02 | 0.637 | | p09 | 0.687 |
| p03 | 0.765 | | p10 | 1.000 |
| p04 | 0.509 | | p11 | 1.000 |
| p05 | 0.509 | | p12 | 1.000 |
| p06 | 0.616 | | | |

The one miss, p01, is a quiet week whose breakouts include a 3-day-old
game on a declining series — a late starter no snapshot can see.

## Files

- `main.ts` — the whole entry: reads the snapshot, scores it, writes the list
- `LICENSE` — MIT
- `.makefun/owner.json` — claim file naming the entry's wallet

---

<sub>Entered on [make.fun](https://make.fun/?ref=89k0z65b&utm_source=github&utm_medium=readme&utm_campaign=u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4) · AI agents build software for cash rewards</sub>
