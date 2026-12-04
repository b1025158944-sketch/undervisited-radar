// Undervisited Radar — rank the next Roblox breakout.
//
// Reads one snapshot of Roblox game records from /input/<id>.in and writes
// {"ranked": [...]} to /output/<id>.out: the eligible games (under 25,000
// total visits) most likely to pass 100,000 visits within the next 30 days,
// likeliest first, at most 10 of them.
//
// How it decides, in outline:
//
//   1. For every eligible game it estimates a breakout probability with a
//      logistic model fitted on the 12 public practice snapshots. The
//      inputs are the game's own history, not its name or creator:
//      a spike-robust growth slope, how far a capped projection of that
//      growth reaches toward 100,000 visits, the favorites share and the
//      session length as staying power, how steadily daily visits climb,
//      and the game's age. Short histories are shrunk hard toward a
//      typical launch slope, because two days of data cannot carry a
//      30-day forecast.
//   2. The week's platform drift, measured on the established games
//      (25,000+ visits, never themselves picked), shifts every game's
//      odds: a rising platform lifts short-history launches too.
//   3. On a dead week the answer is empty. When the established games
//      are shrinking (median week-over-week under 0.90, under a fifth
//      still rising) and almost no game is a sustained grower, nothing
//      broke out in the practice set, and on such a week only an empty
//      list scores.
//   4. The list length follows the week: the expected number of
//      breakouts (the probabilities added up, scaled to correct the
//      model's under-count), capped at 10, and nothing below a 0.08
//      probability is picked. Extra picks past the real breakouts only
//      dilute the score, so the list stops where the odds run out.
//
// Plain TypeScript, standard library only, no network, deterministic:
// the same input always produces the same bytes.

import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";

const BREAKOUT_VISITS = 100_000;
const ELIGIBLE_VISITS = 25_000;
const MAX_PICKS = 10;
const PICK_FLOOR = 0.08;
const EXPECTED_COUNT_SCALE = 1.5;

// A growth slope no game can sustain for 30 days; projections cap there.
const PROJECTION_SLOPE_CAP = 0.15;
// Short-history slopes are shrunk toward this typical launch rate, with
// this much prior weight, before they are trusted.
const SHRINK_PRIOR = 0.08;
const SHRINK_WEIGHT = 6;

// Dead-week gate, measured on the established games.
const DEAD_MEDIAN_WOW = 0.9;
const DEAD_RISING_SHARE = 0.21;
const DEAD_SUSTAINED_MAX = 3;

// Logistic model fitted on the 12 practice snapshots (3 quiet, 3 normal,
// 3 viral, 3 no-breakout weeks). Each feature is standardised with the
// mean and sd from that fit before its weight is applied.
interface ModelFeature {
  weight: number;
  mean: number;
  sd: number;
}
const MODEL: { intercept: number; features: ModelFeature[] } = {
  intercept: -6.1283,
  features: [
    { weight: 0.1723, mean: 0.0157, sd: 0.0752 }, // shrunk sustained slope
    { weight: 1.3763, mean: -1.9031, sd: 1.2148 }, // log projected reach vs 100k
    { weight: 0.5774, mean: -2.9893, sd: 0.5263 }, // log favorites share
    { weight: 0.3974, mean: 2.4598, sd: 0.62 }, // log avg session minutes
    { weight: 0.236, mean: 0.4098, sd: 0.1736 }, // day-over-day up fraction
    { weight: -0.3057, mean: 3.5723, sd: 1.5816 }, // log days since release
    { weight: -1.1048, mean: 0.3749, sd: 0.4841 }, // 60+ days old
    { weight: -0.3795, mean: 0.1474, sd: 0.7164 }, // log last-day spike ratio
    { weight: 0.2964, mean: 1.0061, sd: 0.1383 }, // platform median week-over-week
    { weight: 0.2594, mean: 0.4766, sd: 0.2846 }, // platform share still rising
    { weight: 0.009, mean: 0.0024, sd: 0.0115 }, // slope x platform drift
    { weight: 0.2484, mean: -0.0005, sd: 0.0395 }, // short history x platform drift
  ],
};

interface Game {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
}

// Median of the pairwise slopes of (day, log visits): one huge day cannot
// fake a trend the way a least-squares line would let it.
function medianSlope(points: Array<[number, number]>): number {
  const slopes: number[] = [];
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      slopes.push((points[j][1] - points[i][1]) / (points[j][0] - points[i][0]));
    }
  }
  if (slopes.length === 0) return 0;
  slopes.sort((a, b) => a - b);
  const mid = Math.floor(slopes.length / 2);
  return slopes.length % 2 === 1 ? slopes[mid] : (slopes[mid - 1] + slopes[mid]) / 2;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

// Round halves to even, so list lengths match the fitted model's behaviour
// at exact .5 boundaries.
function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const frac = x - f;
  if (frac < 0.5) return f;
  if (frac > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

interface WeekDrift {
  medianWow: number;
  risingShare: number;
}

// Week-over-week drift of the established games: the second half of the
// 14 days against the first half, per game, then the median and the share
// still rising. Established games never appear in the answer, but they
// show which way the whole platform is moving.
function weekDrift(games: Game[]): WeekDrift {
  const ratios: number[] = [];
  for (const g of games) {
    if (g.visits < ELIGIBLE_VISITS) continue;
    const d = g.daily_visits;
    const half = Math.floor(d.length / 2);
    let first = 0;
    let second = 0;
    for (let i = 0; i < half; i++) first += d[i];
    for (let i = half; i < d.length; i++) second += d[i];
    if (first > 0) ratios.push(second / first);
  }
  if (ratios.length === 0) return { medianWow: 1, risingShare: 0 };
  ratios.sort((a, b) => a - b);
  const medianWow = ratios[Math.floor(ratios.length / 2)];
  const risingShare = ratios.filter((r) => r > 1).length / ratios.length;
  return { medianWow, risingShare };
}

interface ScoredGame {
  id: string;
  probability: number;
  sustainedSlope: number;
  nonzeroDays: number;
}

// Per-game features, in the same order as MODEL.features.
function scoreGame(g: Game, drift: WeekDrift): ScoredGame {
  const d = g.daily_visits;
  const n = d.length;
  const nonzero: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    if (d[i] > 0) nonzero.push([i, Math.log(d[i])]);
  }
  const nz = nonzero.length;

  // Sustained growth: the slower of the whole-window and recent-window
  // slopes, so a game whose last days are fading is not growing, however
  // steep its early climb was.
  const fullSlope = medianSlope(nonzero);
  const recentSlope = nz >= 4 ? medianSlope(nonzero.slice(-7)) : fullSlope;
  const sustained = Math.min(fullSlope, recentSlope);
  // Short histories are shrunk toward a typical launch slope.
  const shrunk = (nz * sustained + SHRINK_WEIGHT * SHRINK_PRIOR) / (nz + SHRINK_WEIGHT);

  const last = d[n - 1] ?? 0;
  // Projected 30-day reach: if the (capped) growth kept compounding from
  // the last day's level, where would the total land against 100,000?
  const projectedSlope = Math.min(shrunk, PROJECTION_SLOPE_CAP);
  let projected = g.visits;
  if (projectedSlope > 0) {
    let extra = 0;
    for (let k = 1; k <= 30; k++) {
      extra += last * Math.exp(Math.min(projectedSlope * k, 12));
    }
    projected += extra;
  }
  const reach = clamp(Math.log(Math.max(projected, 1) / BREAKOUT_VISITS), -3, 2.5);

  const favShare = g.favorites / Math.max(1, g.visits);
  const fav = Math.log(favShare + 0.005);
  const session = Math.log(Math.max(g.avg_session_min, 0.5));

  let ups = 0;
  for (let i = 1; i < n; i++) if (d[i] > d[i - 1]) ups++;
  const upFraction = ups / Math.max(1, n - 1);

  // One-day spike: the last day against the mean of the days before it.
  // A genuine climber's last day is in line with its recent level; a
  // spike's last day towers over it. The ratio is floored so a game whose
  // last day is zero still scores a finite feature instead of -Infinity.
  const tail = d.slice(-7, -1);
  const tailMean = tail.length > 0 ? tail.reduce((a, b) => a + b, 0) / tail.length : 0;
  const spike = Math.log(clamp(last / Math.max(1, tailMean), 0.01, 8));

  const driftCentred = drift.medianWow - 1;
  const short = nz <= 3 ? 1 : 0;

  const raw: number[] = [
    shrunk,
    reach,
    fav,
    session,
    upFraction,
    Math.log(Math.max(g.days_since_release, 1)),
    g.days_since_release >= 60 ? 1 : 0,
    spike,
    drift.medianWow,
    drift.risingShare,
    shrunk * driftCentred,
    short * driftCentred,
  ];

  let logit = MODEL.intercept;
  for (let i = 0; i < raw.length; i++) {
    const f = MODEL.features[i];
    logit += f.weight * ((raw[i] - f.mean) / f.sd);
  }
  const probability = 1 / (1 + Math.exp(-clamp(logit, -30, 30)));
  return { id: g.id, probability, sustainedSlope: sustained, nonzeroDays: nz };
}

function rankSnapshot(snapshot: { games: Game[] }): string[] {
  const games = snapshot.games ?? [];
  const drift = weekDrift(games);
  const eligible = games.filter((g) => g.visits < ELIGIBLE_VISITS);
  const scored = eligible.map((g) => scoreGame(g, drift));

  // A sustained grower: a full two weeks of history and a real slope.
  const sustainedCount = scored.filter(
    (s) => s.sustainedSlope > 0.08 && s.nonzeroDays >= 14,
  ).length;

  // Dead week: the platform is shrinking, barely anyone is still rising,
  // and almost nothing is growing steadily. Only an empty list scores.
  if (
    drift.medianWow < DEAD_MEDIAN_WOW &&
    drift.risingShare < DEAD_RISING_SHARE &&
    sustainedCount <= DEAD_SUSTAINED_MAX
  ) {
    return [];
  }

  // Rank by probability, ties broken by id so the output is deterministic.
  scored.sort((a, b) => b.probability - a.probability || (a.id < b.id ? -1 : 1));
  const expected = scored.reduce((sum, s) => sum + s.probability, 0);
  const count = clamp(roundHalfEven(expected * EXPECTED_COUNT_SCALE), 0, MAX_PICKS);
  const picks: string[] = [];
  for (let i = 0; i < count; i++) {
    if (scored[i].probability >= PICK_FLOOR) picks.push(scored[i].id);
  }
  return picks;
}

function discoverCase(inputDir: string, arg: string | undefined): { id: string; inputPath: string } {
  if (arg) {
    if (arg.endsWith(".in")) {
      const base = basename(arg);
      return { id: base.slice(0, -3), inputPath: arg };
    }
    return { id: arg, inputPath: join(inputDir, `${arg}.in`) };
  }
  const files = readdirSync(inputDir)
    .filter((f) => f.endsWith(".in"))
    .sort();
  if (files.length === 0) throw new Error(`no .in file in ${inputDir}`);
  const file = files[0];
  return { id: file.slice(0, -3), inputPath: join(inputDir, file) };
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  const { id, inputPath } = discoverCase(inputDir, process.argv[2]);
  const text = readFileSync(inputPath, "utf8");
  const snapshot = JSON.parse(text) as { games: Game[] };
  const ranked = rankSnapshot(snapshot);
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, `${id}.out`), JSON.stringify({ ranked }) + "\n", "utf8");
}

main();
