// Undervisited Radar: rank the Roblox games most likely to break out.
//
// Reads one snapshot from /input/<id>.in (or $MAKEFUN_INPUT_DIR) and writes
// {"ranked": [...]} to /output/<id>.out (or $MAKEFUN_OUTPUT_DIR).
// Node 22, standard library only, no network, deterministic.
//
// Model: a logistic forecaster fitted on the 12 public practice snapshots.
// For each eligible game (visits < 25,000) it scores the chance of reaching
// 100,000 visits within 30 days from:
//   - sustained daily-visits growth (Theil-Sen slope of log daily visits,
//     and the slower of the full-window and recent-window slopes, so a
//     one-day spike that fades does not count as growth),
//   - the projected 30-day total if that growth kept compounding,
//   - staying power: favorites/visits and average session length,
//   - consistency: how often daily visits rose day over day,
//   - age (games 60+ days old never broke out in the practice set),
//   - the week's platform drift, measured on the established games
//     (visits >= 25,000): their median week-over-week ratio and the share
//     still rising. When the platform is shrinking, almost nothing is
//     rising and almost no game is a sustained grower, the answer is the
//     empty list: on a week where nothing breaks out only an empty list
//     scores.
// The list length adapts to the week: it is the expected number of
// breakouts (the sum of the per-game probabilities), capped at 10, so a
// quiet week emits a short list and a viral week a full one.

import * as fs from "node:fs";
import * as path from "node:path";

type Game = {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
};

// --- fitted logistic weights (fit on the 12 public practice snapshots) ---
// Feature order: lc, favr, sess, sEff, logBase, nz, age60, spike, ratio7,
// slopeRecent, driftEst, logStrong, cons, s3. Binary features (age60,
// spike) are used raw; the rest are standardised with MU / SD below.
const W = [
  -4.5433, 0.8565, 0.3367, 0.3154, 0.2433, 0.5307, 0.2006, -1.1099, -0.2046,
  -0.162, -0.1154, 0.0886, 0.4616, 0.2213, -0.0244,
];
const MU = [
  -2.0177, 0.5233, 1.3718, 0.2562, 0.9222, 0.8523, 0.0, 0.0, 1.0823, 0.0256,
  1.0857, 1.4524, 0.4476, 0.1058,
];
const SD = [
  1.6292, 0.2932, 0.7252, 0.6223, 0.3073, 0.2877, 1.0, 1.0, 1.9301, 1.4161,
  0.1607, 1.4262, 0.1574, 2.9968,
];

const PICK_FLOOR = 0.08; // a pick needs at least this probability
const TARGET = 100000; // breakout threshold on total visits
const ELIGIBLE_MAX = 25000;

// Upper median (element at index len/2 after sorting), matching the
// calibration code's Theil-Sen and median-ratio definitions.
function upperMedian(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[s.length >> 1];
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Theil-Sen slope: the median pairwise slope, robust to a single spike day.
function theilSen(xs: number[], ys: number[]): number {
  const slopes: number[] = [];
  for (let i = 0; i < xs.length; i++) {
    for (let j = i + 1; j < xs.length; j++) {
      slopes.push((ys[j] - ys[i]) / (xs[j] - xs[i]));
    }
  }
  if (slopes.length === 0) return 0;
  return upperMedian(slopes);
}

// Sum of daily visits over the next 30 days if daily visits keep growing
// at rate s from `base` (geometric series; s ~ 0 means flat).
function growthSum(base: number, s: number): number {
  if (s <= 0.001) return base * 30;
  return (base * (Math.pow(1 + s, 30) - 1)) / s;
}

type Feats = {
  x: number[];
  sEff: number;
  nz: number;
  age: number;
  spike: number;
};

function gameFeatures(g: Game): Feats {
  const dv = g.daily_visits;
  const n = dv.length;
  const nzIdx: number[] = [];
  const nzVal: number[] = [];
  for (let i = 0; i < n; i++) {
    if (dv[i] > 0) {
      nzIdx.push(i);
      nzVal.push(dv[i]);
    }
  }
  let slope = 0;
  let fitLast = 0;
  if (nzIdx.length >= 2) {
    const ys = nzVal.map((v) => Math.log(v));
    slope = theilSen(nzIdx, ys);
    const inter = median(ys.map((y, k) => y - slope * nzIdx[k]));
    fitLast = Math.exp(inter + slope * (n - 1));
  } else if (nzIdx.length === 1) {
    fitLast = nzVal[0];
  }
  // Recent-window slope (last 7 days with data).
  let slopeRecent = slope;
  const rzIdx: number[] = [];
  const rzVal: number[] = [];
  for (let k = 0; k < nzIdx.length; k++) {
    if (nzIdx[k] >= n - 7) {
      rzIdx.push(nzIdx[k]);
      rzVal.push(nzVal[k]);
    }
  }
  if (rzIdx.length >= 2) {
    slopeRecent = theilSen(rzIdx, rzVal.map((v) => Math.log(v)));
  }
  // Effective growth rate: new launches have too little history to trust a
  // raw slope, so shrink theirs toward a typical launch rate (and cap it);
  // established games must be growing both overall and recently.
  let sEff: number;
  if (nzIdx.length === 1) {
    sEff = 0.15;
  } else if (nzIdx.length <= 3) {
    sEff = Math.min(0.2 * Math.max(slope, 0) + 0.8 * 0.12, 0.18);
  } else if (nzIdx.length < 7) {
    sEff = 0.7 * slope + 0.3 * 0.12;
  } else {
    sEff = Math.min(slope, slopeRecent);
  }
  sEff = Math.max(-0.02, Math.min(sEff, 0.3));

  const base = nzIdx.length >= 2 ? fitLast : nzIdx.length === 1 ? nzVal[0] : 0;
  const proj = g.visits + growthSum(base, sEff);
  const lc = Math.log(Math.max(proj, 1) / TARGET);

  const last7 = dv.slice(-7);
  const first7 = dv.slice(0, 7);
  const mean = (xs: number[]) =>
    xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
  const ratio7 = Math.log(
    Math.max(mean(last7), 1) / Math.max(mean(first7), 1),
  );

  const spike = dv.length > 0 && dv[n - 1] > 2 * Math.max(fitLast, 1) ? 1 : 0;
  const favr = Math.min(g.favorites / Math.max(g.visits, 1), 0.15);
  const sess = Math.min(Math.max(g.avg_session_min, 0), 30);

  let cons = 0.5;
  if (nzVal.length >= 3) {
    let ups = 0;
    for (let k = 0; k + 1 < nzVal.length; k++) {
      if (nzVal[k + 1] > nzVal[k] * 1.02) ups++;
    }
    cons = ups / (nzVal.length - 1);
  }
  // Last-3-days slope.
  let s3 = 0;
  const r3Idx: number[] = [];
  const r3Val: number[] = [];
  for (let k = 0; k < nzIdx.length; k++) {
    if (nzIdx[k] >= n - 3) {
      r3Idx.push(nzIdx[k]);
      r3Val.push(nzVal[k]);
    }
  }
  if (r3Idx.length >= 2) {
    s3 = theilSen(r3Idx, r3Val.map((v) => Math.log(v)));
  }

  return {
    x: [
      lc,
      favr * 10,
      sess / 10,
      sEff * 10,
      Math.log(Math.max(base, 1)) / 5,
      nzIdx.length / 14,
      g.days_since_release >= 60 ? 1 : 0,
      spike,
      ratio7,
      slopeRecent * 10,
      0, // driftEst, filled in by the caller (same for the whole snapshot)
      0, // logStrong, filled in by the caller
      cons,
      s3 * 10,
    ],
    sEff,
    nz: nzIdx.length,
    age: g.days_since_release,
    spike,
  };
}

function sigmoid(z: number): number {
  if (z > 30) return 1;
  if (z < -30) return 0;
  return 1 / (1 + Math.exp(-z));
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR || "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  let inputPath = "";
  let caseId = "";
  let outputPath = "";

  const arg = process.argv[2];
  if (arg) {
    if (arg.endsWith(".in") && fs.existsSync(arg)) {
      inputPath = arg;
      caseId = path.basename(arg, ".in");
    } else if (/^[A-Za-z0-9_-]+$/.test(arg)) {
      caseId = arg;
      inputPath = path.join(inputDir, `${caseId}.in`);
    }
  }
  if (!inputPath) {
    const files = fs
      .readdirSync(inputDir)
      .filter((f) => f.endsWith(".in"))
      .sort();
    if (files.length === 0) {
      throw new Error(`no .in file found in ${inputDir}`);
    }
    inputPath = path.join(inputDir, files[0]);
    caseId = path.basename(files[0], ".in");
  }
  if (process.argv[3]) {
    outputPath = process.argv[3];
  } else {
    outputPath = path.join(outputDir, `${caseId}.out`);
  }

  const snap = JSON.parse(fs.readFileSync(inputPath, "utf8")) as {
    games: Game[];
  };
  const games = snap.games || [];

  // --- week-level signals from the established games (>= 25k visits) ---
  const established = games.filter((g) => g.visits >= ELIGIBLE_MAX);
  const weekSum = (g: Game, from: number, to: number) => {
    let s = 0;
    for (let i = from; i < to && i < g.daily_visits.length; i++) s += g.daily_visits[i];
    return s;
  };
  let t0 = 0;
  let t1 = 0;
  const ratios: number[] = [];
  let rising = 0;
  for (const g of established) {
    const a = weekSum(g, 0, 7);
    const b = weekSum(g, 7, 14);
    t0 += a;
    t1 += b;
    ratios.push(b / Math.max(a, 1));
    if (b > a) rising++;
  }
  const driftEst = t1 / Math.max(t0, 1);
  const medRatio = ratios.length > 0 ? upperMedian(ratios) : 1;
  const fracUp = established.length > 0 ? rising / established.length : 0;

  // --- per-game probabilities ---
  const eligible = games.filter((g) => g.visits < ELIGIBLE_MAX);
  const feats = eligible.map((g) => ({ id: g.id, f: gameFeatures(g) }));
  const strong = feats.filter(
    (e) => e.f.sEff >= 0.12 && e.f.nz >= 5 && e.f.age < 60 && e.f.spike < 1,
  ).length;
  const logStrong = Math.log1p(strong);

  const scored = feats.map((e) => {
    e.f.x[10] = driftEst;
    e.f.x[11] = logStrong;
    let z = W[0];
    for (let j = 0; j < e.f.x.length; j++) {
      z += W[j + 1] * ((e.f.x[j] - MU[j]) / SD[j]);
    }
    return { id: e.id, p: sigmoid(z) };
  });
  scored.sort((a, b) => (b.p - a.p) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // --- a week where nothing breaks out: answer empty ---
  // The platform is shrinking (established games' median week-over-week
  // ratio under 0.90, under a fifth still rising) and almost no game is a
  // sustained grower. Only applied to full-size snapshots.
  let ranked: string[] = [];
  const noBreakoutWeek =
    eligible.length >= 50 &&
    medRatio < 0.9 &&
    fracUp < 0.21 &&
    strong < 3;
  if (!noBreakoutWeek) {
    const sumP = scored.reduce((a, s) => a + s.p, 0);
    const k = Math.max(1, Math.min(10, Math.round(sumP)));
    ranked = scored
      .filter((s) => s.p >= PICK_FLOOR)
      .slice(0, k)
      .map((s) => s.id);
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify({ ranked }) + "\n", "utf8");
}

main();
