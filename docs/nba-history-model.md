# Basketball Lock-In: multi-horizon game-score model

## What changed

The previous model borrowed the owner's manual workflow: use each player's last ten
games and adjust toward the next matchup projection. That can be too volatile.
The current model uses overlapping windows from **up to 100 completed games**
(current and previous regular seasons). Weights are 50% latest ten, 33.5% latest
30, and 16.5% entire available window up to 100. This preserves form while adding
a reliable baseline; when a player has only ten games all windows converge to the
original equal-weight distribution. With fewer than four real games, projection-
based fallback is used for planning, and the UI labels the odds as limited history.

Apply the league's scoring settings to real box scores. For each future game, shift
the empirical distribution toward its Sleeper projection (square root of the
projection/history mean ratio, clipped to 0.75–1.25 before taking the square root).
The play probability uses the available injury designation, with explicit out at
zero and no assumed recovery. DNP outcomes carry a zero-score mass. The probability
of improving is one minus the product of per-game probabilities of not improving.
The model currently assumes independence between games, an approximation to revisit.

The *same weighted score distributions* feed all simulations: standalone stopping
value, bench-vs-starter opportunity, slot matching, target, recommendation and
opponent totals. The recommendation is not simply the largest improvement
probability; existing legal lineup, cutoff, roster, recorded-lock and win-vs-points
constraints remain. No actions are taken in Sleeper.

The history refresh reads completed regular-season games from current and previous
seasons, using schedule game IDs to exclude partial/live games and DNPs. It keeps
100 appearances per player, refreshes the last two weeks/catches up on missed weeks,
and keeps the last good dataset if a completed box score is incomplete.

## Evaluation, December 31, 2026

Used 40,609 unique completed player-game records from 2025 and 2026 weeks 1–10.
For each player/week, simulate one decision after a completed score with ten or more
historical played games and at least one scheduled future game. Use only box scores
up to that decision, exclude observed midweek team changes and games with incomplete
team coverage, and treat a nonappearance as zero. For 2026 use the latest repository
projection/player snapshot published before the next morning cutoff (15:00 UTC), same
week, at most 72 hours old. Historic projection API responses can be revised after
games and are NOT used as predecision input.

Compared a small grid of 30/60/100 windows, 25% or 50% weight on last 10, remaining
weight split 67/33 between last 30 and longest window (30-only uses all remaining
weight on last 30), and half/full projection adjustment. The production choice
was the lowest Brier score on 2026 weeks 1–7 with all future projections known
(2,089 cases). Freeze the model before comparing weeks 8–10; these weeks were
previously explored for a simpler history-only blend, not used to fit this
projection-inclusive model. Do not retune using these results.

| Comparison | Cases | Old Brier | New Brier | Old log loss | New log loss |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2026 weeks 1–7, train, complete archived projections | 2,089 | 0.19110 | 0.18702 | 0.62499 | 0.58529 |
| 2026 weeks 8–10, test, complete archived projections | 912 | 0.19856 | 0.19188 | 0.67810 | 0.60023 |
| 2026 weeks 8–10, all scheduled cases (some missing projections) | 1,108 | 0.19954 | 0.19342 | 0.67231 | 0.60135 |
| 2025 weeks 18–25, history-only retrospective | 3,026 | 0.20695 | 0.19969 | 0.73066 | 0.63646 |

Lower is better: the projection-inclusive test shows ~3.4% lower Brier error
and ~11.5% lower log loss. Test per-game score RMSE was 11.675 vs 11.650 points
(old vs new), comparable. Average predicted event rate 60.8%, actual 59.1%
(old 59.2%): calibration still needs monitoring, not a claim of universal
improvement. This is not proof of better matchup W/L or actual optimal locks:
starter-at-tip history and explicit locks are not available in public Sleeper
data; players recur across weeks, and historic injury snapshots can lag.
Evaluate new untouched weeks and the private verified decision/outcome records
before changing hyperparameters again.

## Reproduce

Use the public league's scoring settings saved as `league.json`; download
`schedule-2025.json` and `schedule-2026.json` from
`https://api.sleeper.com/schedule/nba/regular/<season>` and
`stats-2025-1.json` … `stats-2025-25.json`,
`stats-2026-1.json` … `stats-2026-10.json` from
`https://api.sleeper.com/stats/nba/<season>/<week>?season_type=regular`
into a local folder outside the repository. Use a full checkout (not shallow):
`node scripts/nba-lockin-backtest.js <folder>`. It reads Git's historical public
projection/player snapshots and uses the actual JS model code; no private
decision log or actual Sleeper transaction is needed.

The evaluation period is fixed to avoid accidentally tuning on the future.
For the next experiment add a new, untouched test period and freeze the current
distribution as the baseline. Future improvements: player-level role/minutes
changes, better historical availability by known status, schedule/rest and
correlation calibration, and legal roster-wide decision replay.
