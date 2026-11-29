// Club rankings and squad power.
//
// Club rating: every club starts at 1500 and moves after each rated match, like a chess rating.
// Beating a stronger club earns more than beating a weaker one, so thrashing weak sides doesn't
// climb the table. League matches count more than friendlies; the size of the win counts a little.
// Tennis-ball and leather-ball cricket are rated separately. One-off sides are never rated, and a
// match against one doesn't move the club's rating.
//
// Player form: recent innings and spells, the latest counting most. Batting is runs, adjusted for
// how fast they came compared with the rest of that match; bowling is wickets plus runs saved
// against that match's scoring rate. Both are on a 0 to 100 scale.
//
// Squad power: the strength of an XI, from its best six batters and best five bowlers (an
// all-rounder can count in both).

export type BallKind = 'leather' | 'tennis';

export const RATING = {
  start: 1500,
  kLeague: 32,
  kFriendly: 20,
  /** Fewer rated matches than this: shown as provisional, and the rating moves faster. */
  provisionalUnder: 5,
  provisionalBoost: 1.5,
  /** To appear in a ranking: this many rated matches in the last activeDays. */
  minActive: 5,
  activeDays: 365,
  /** After idleGraceDays without a match, the shown rating drifts down idlePerMonth a month, at most idleMax. */
  idleGraceDays: 90,
  idlePerMonth: 10,
  idleMax: 100,
} as const;

const DAY = 86_400_000;

export interface RatedMatch {
  matchId: string;
  /** When it was played (ISO). */
  at: string;
  homeTeamId: string;
  awayTeamId: string;
  ballType: BallKind;
  league: boolean;
  winnerTeamId?: string;
  tie: boolean;
  /** The winner's margin: runs when they batted first, wickets when they chased. */
  margin?: { runs?: number; wickets?: number };
}

export interface ClubRatingRow {
  teamId: string;
  ballType: BallKind;
  rating: number;
  played: number;
  wins: number;
  losses: number;
  ties: number;
  lastPlayedAt: string;
}

export interface RatingChange {
  matchId: string;
  teamId: string;
  ballType: BallKind;
  before: number;
  after: number;
  at: string;
}

/** The chance A beats B from their ratings (0 to 1). */
export function expectedScore(ratingA: number, ratingB: number): number {
  return 1 / (1 + Math.pow(10, (ratingB - ratingA) / 400));
}

/** A bigger win moves ratings a little more: up to 1.5 times for a thrashing. */
export function marginMultiplier(margin?: RatedMatch['margin']): number {
  if (!margin) return 1;
  const extra = margin.runs !== undefined ? Math.log1p(Math.max(0, margin.runs) / 10) * 0.15 : margin.wickets !== undefined ? Math.max(0, margin.wickets) * 0.05 : 0;
  return 1 + Math.min(0.5, extra);
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Plays every match in date order and returns each club's rating and every change. */
export function rateMatches(matches: RatedMatch[]): { ratings: ClubRatingRow[]; changes: RatingChange[] } {
  const rows = new Map<string, ClubRatingRow>();
  const changes: RatingChange[] = [];
  const row = (teamId: string, ballType: BallKind, at: string) => {
    const key = `${teamId}|${ballType}`;
    let r = rows.get(key);
    if (!r) rows.set(key, (r = { teamId, ballType, rating: RATING.start, played: 0, wins: 0, losses: 0, ties: 0, lastPlayedAt: at }));
    return r;
  };
  const ordered = [...matches].sort((a, b) => a.at.localeCompare(b.at) || a.matchId.localeCompare(b.matchId));
  for (const m of ordered) {
    if (m.homeTeamId === m.awayTeamId) continue;
    if (!m.tie && !m.winnerTeamId) continue;
    const home = row(m.homeTeamId, m.ballType, m.at);
    const away = row(m.awayTeamId, m.ballType, m.at);
    const expHome = expectedScore(home.rating, away.rating);
    const scoreHome = m.tie ? 0.5 : m.winnerTeamId === m.homeTeamId ? 1 : 0;
    const mult = m.tie ? 1 : marginMultiplier(m.margin);
    const k = (r: ClubRatingRow) => (m.league ? RATING.kLeague : RATING.kFriendly) * (r.played < RATING.provisionalUnder ? RATING.provisionalBoost : 1);
    const deltaHome = k(home) * mult * (scoreHome - expHome);
    const deltaAway = k(away) * mult * (1 - scoreHome - (1 - expHome));
    for (const [r, d, s] of [
      [home, deltaHome, scoreHome],
      [away, deltaAway, 1 - scoreHome],
    ] as const) {
      const before = r.rating;
      r.rating = round1(r.rating + d);
      r.played += 1;
      if (s === 1) r.wins += 1;
      else if (s === 0) r.losses += 1;
      else r.ties += 1;
      r.lastPlayedAt = m.at;
      changes.push({ matchId: m.matchId, teamId: r.teamId, ballType: m.ballType, before, after: r.rating, at: m.at });
    }
  }
  return { ratings: [...rows.values()], changes };
}

/** The rating to show: drifts down slowly once a club hasn't played for a while. */
export function shownRating(row: Pick<ClubRatingRow, 'rating' | 'lastPlayedAt'>, now = Date.now()): number {
  const idleDays = (now - Date.parse(row.lastPlayedAt)) / DAY - RATING.idleGraceDays;
  if (idleDays <= 0) return row.rating;
  return round1(row.rating - Math.min(RATING.idleMax, (idleDays / 30) * RATING.idlePerMonth));
}

/** Whether a club appears in rankings: enough rated matches recently. */
export function isRanked(recentPlayed: number): boolean {
  return recentPlayed >= RATING.minActive;
}

export const isProvisional = (played: number) => played < RATING.provisionalUnder;

// ---------------------------------------------------------------------------------- player form

export const FORM = {
  /** Innings and spells counted, newest first. */
  samples: 10,
  /** Each older sample counts this much of the one after it. */
  decay: 0.85,
  /** Fewer batting and bowling samples together than this: provisional. */
  provisionalUnder: 5,
  /** A player with no figures yet counts as this in squad power. */
  unknown: 30,
} as const;

export interface InningsSample {
  at: string;
  runs: number;
  balls: number;
  /** Runs per legal ball across the whole match, both sides. */
  matchRunsPerBall: number;
}

export interface SpellSample {
  at: string;
  balls: number;
  runs: number;
  wickets: number;
  matchRunsPerBall: number;
}

function weighted(values: { at: string; v: number }[]): number | undefined {
  const recent = [...values].sort((a, b) => b.at.localeCompare(a.at)).slice(0, FORM.samples);
  if (!recent.length) return undefined;
  let sum = 0;
  let weights = 0;
  recent.forEach((x, i) => {
    const w = Math.pow(FORM.decay, i);
    sum += x.v * w;
    weights += w;
  });
  return sum / weights;
}

/** Batting form, 0 to 100: 30 runs an innings at the match's pace is about 63, 60 is about 86. */
export function battingForm(innings: InningsSample[]): number | undefined {
  const avg = weighted(
    innings.map((s) => {
      const sr = s.balls > 0 ? s.runs / s.balls : 0;
      const pace = s.matchRunsPerBall > 0 ? Math.min(2, Math.max(0.5, sr / s.matchRunsPerBall)) : 1;
      return { at: s.at, v: s.runs * (0.5 + 0.5 * pace) };
    }),
  );
  return avg === undefined ? undefined : Math.round(100 * (1 - Math.exp(-avg / 30)));
}

/** Bowling form, 0 to 100: two wickets a spell at the match's rate is about 81; none and expensive is low. */
export function bowlingForm(spells: SpellSample[]): number | undefined {
  const avg = weighted(spells.filter((s) => s.balls > 0).map((s) => ({ at: s.at, v: s.wickets * 20 + (s.matchRunsPerBall * s.balls - s.runs) })));
  return avg === undefined ? undefined : Math.round(100 / (1 + Math.exp(-(avg - 10) / 12)));
}

export interface PlayerForm {
  batting?: number;
  bowling?: number;
  innings: number;
  spells: number;
}

export const formProvisional = (f: PlayerForm) => f.innings + f.spells < FORM.provisionalUnder;

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** An XI's power, 0 to 100: its best six batters and best five bowlers. Unknown players count as FORM.unknown. */
export function squadPower(xi: (PlayerForm | undefined)[]): number {
  if (!xi.length) return 0;
  const bat = xi.map((f) => f?.batting ?? FORM.unknown).sort((a, b) => b - a).slice(0, 6);
  const bowl = xi.map((f) => f?.bowling ?? FORM.unknown).sort((a, b) => b - a).slice(0, 5);
  while (bat.length < 6) bat.push(0);
  while (bowl.length < 5) bowl.push(0);
  return Math.round(0.55 * mean(bat) + 0.45 * mean(bowl));
}

/** The squad's strongest XI by power: picked greedily from each player's better skill. */
export function bestXI<T extends { id: string; form?: PlayerForm }>(squad: T[]): T[] {
  const value = (f?: PlayerForm) => {
    const a = f?.batting ?? FORM.unknown;
    const b = f?.bowling ?? FORM.unknown;
    return Math.max(a, b) + 0.3 * Math.min(a, b);
  };
  return [...squad].sort((x, y) => value(y.form) - value(x.form)).slice(0, 11);
}

/** Home's chance of winning, from the clubs' ratings and, when known, the two XIs' power. */
export function winChance(homeRating: number, awayRating: number, homePower?: number, awayPower?: number): number {
  const power = homePower !== undefined && awayPower !== undefined ? (homePower - awayPower) * 8 : 0;
  return expectedScore(homeRating + power, awayRating);
}
