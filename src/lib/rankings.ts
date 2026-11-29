// Club ratings, rankings, player form and squad power on the server. Ratings are rebuilt from
// every finished match in date order (so a corrected or voided result fixes itself), stored for
// fast ranking pages and the rating chart. Player form is worked out from the replayed matches
// the stats pages already keep in memory.

import type { Match } from '@/api/types';
import { battingForm, bowlingForm, isRanked, isProvisional, rateMatches, RATING, shownRating, type BallKind, type InningsSample, type PlayerForm, type RatedMatch, type SpellSample } from '@/engine';
import { prisma } from '~/db/client';
import { newId } from '~/lib/ids';
import { toMatch } from '~/lib/repo';
import { replayedMatches } from '~/services/stats';

const DAY = 86_400_000;

/** A friendly's ball type: leather friendlies have free hits on, tennis ones don't. */
export function ballTypeOf(m: Pick<Match, 'competitionId' | 'conditions'>, competitionBallType?: string): BallKind {
  if (m.competitionId && (competitionBallType === 'leather' || competitionBallType === 'tennis')) return competitionBallType;
  return m.conditions?.freeHit ? 'leather' : 'tennis';
}

/** The winner's margin from the stored scores: runs when they batted first, wickets when they chased. */
export function marginOf(m: Pick<Match, 'scores' | 'result' | 'playingXI'>): RatedMatch['margin'] {
  const winner = m.result?.winnerTeamId;
  if (!winner || m.scores.length < 2) return undefined;
  const [first, second] = m.scores;
  if (first.teamId === winner) return { runs: Math.max(0, first.runs - second.runs) };
  const xi = m.playingXI?.[winner]?.length ?? 11;
  return { wickets: Math.max(0, xi - 1 - second.wickets) };
}

/** Every finished, decided match between two real clubs, ready for rating. */
async function ratedMatches(): Promise<RatedMatch[]> {
  const raw = await prisma.match.findMany({ where: { status: 'completed', practice: false, draft: false } });
  const playedAt = new Map(raw.map((r) => [r.id, (r.startedAt ?? r.startsAt).toISOString()]));
  const rows = raw.map(toMatch);
  const teamIds = [...new Set(rows.flatMap((m) => [m.homeTeamId, m.awayTeamId]))];
  const real = new Set((await prisma.team.findMany({ where: { id: { in: teamIds }, adHoc: false }, select: { id: true } })).map((t) => t.id));
  const compIds = [...new Set(rows.map((m) => m.competitionId).filter((c): c is string => !!c))];
  const ballTypes = new Map((await prisma.competition.findMany({ where: { id: { in: compIds } }, select: { id: true, ballType: true } })).map((c) => [c.id, c.ballType]));
  const out: RatedMatch[] = [];
  for (const m of rows) {
    const outcome = m.result?.outcome;
    if (outcome !== 'win' && outcome !== 'tie') continue;
    if (!real.has(m.homeTeamId) || !real.has(m.awayTeamId)) continue;
    out.push({
      matchId: m.id,
      at: playedAt.get(m.id) ?? m.startsAt,
      homeTeamId: m.homeTeamId,
      awayTeamId: m.awayTeamId,
      ballType: ballTypeOf(m, m.competitionId ? ballTypes.get(m.competitionId) : undefined),
      league: !!m.competitionId,
      winnerTeamId: outcome === 'win' ? m.result?.winnerTeamId : undefined,
      tie: outcome === 'tie',
      margin: outcome === 'win' ? marginOf(m) : undefined,
    });
  }
  return out;
}

/** Rebuilds every club's rating and history. */
export async function recomputeClubRatings(): Promise<{ clubs: number; matches: number }> {
  const matches = await ratedMatches();
  const { ratings, changes } = rateMatches(matches);
  await prisma.$transaction([
    prisma.clubRatingChange.deleteMany({}),
    prisma.clubRating.deleteMany({}),
    prisma.clubRating.createMany({ data: ratings.map((r) => ({ ...r, lastPlayedAt: new Date(r.lastPlayedAt) })) }),
    prisma.clubRatingChange.createMany({ data: changes.map((c) => ({ id: newId('rchg'), teamId: c.teamId, ballType: c.ballType, matchId: c.matchId, before: c.before, after: c.after, at: new Date(c.at) })) }),
  ]);
  return { clubs: ratings.length, matches: matches.length };
}

// After a result, ratings are rebuilt shortly after (several results close together share one rebuild).
let timer: ReturnType<typeof setTimeout> | undefined;
let running: Promise<unknown> | undefined;
export function scheduleRatingRefresh(delayMs = 5_000) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    running = (running ?? Promise.resolve()).then(() => recomputeClubRatings()).catch(() => {});
  }, delayMs);
  timer.unref?.();
}

// ---------------------------------------------------------------------------------- rankings

export type RankingScope = { kind: 'country'; country: string } | { kind: 'region'; regionId: string } | { kind: 'city'; city: string };

/** The cities a ranking covers. */
async function citiesFor(scope: RankingScope): Promise<string[] | undefined> {
  if (scope.kind === 'city') return [scope.city];
  const regions = await prisma.region.findMany({ where: scope.kind === 'region' ? { id: scope.regionId } : { country: scope.country } });
  return regions.flatMap((r) => (r.cities as string[]) ?? []);
}

/** How many rated matches each club played in the last year. */
async function recentPlayed(teamIds: string[], ballType: BallKind, now = Date.now()) {
  const rows = await prisma.clubRatingChange.groupBy({ by: ['teamId'], where: { teamId: { in: teamIds }, ballType, at: { gte: new Date(now - RATING.activeDays * DAY) } }, _count: { _all: true } });
  return new Map(rows.map((r) => [r.teamId, r._count._all]));
}

export interface RankingRow {
  rank: number;
  teamId: string;
  name: string;
  shortName: string;
  city: string;
  colors: string[];
  logoUrl?: string;
  rating: number;
  played: number;
  wins: number;
  losses: number;
  ties: number;
  /** The last match's change, for the up and down arrows. */
  lastChange?: number;
}

/** Clubs in the scope, best first: only those with enough recent matches. */
export async function ranking(scope: RankingScope, ballType: BallKind, now = Date.now()): Promise<RankingRow[]> {
  const cities = await citiesFor(scope);
  const lower = cities?.map((c) => c.toLowerCase());
  const teams = await prisma.team.findMany({ where: { adHoc: false }, select: { id: true, name: true, shortName: true, city: true, colors: true, logoUrl: true } });
  const inScope = teams.filter((t) => !lower || lower.includes(t.city.trim().toLowerCase()));
  const byId = new Map(inScope.map((t) => [t.id, t]));
  const rows = await prisma.clubRating.findMany({ where: { ballType, teamId: { in: [...byId.keys()] } } });
  const recent = await recentPlayed(rows.map((r) => r.teamId), ballType, now);
  const last = await lastChanges(rows.map((r) => r.teamId), ballType);
  return rows
    .filter((r) => isRanked(recent.get(r.teamId) ?? 0))
    .map((r) => ({ r, shown: shownRating({ rating: r.rating, lastPlayedAt: r.lastPlayedAt.toISOString() }, now) }))
    .sort((a, b) => b.shown - a.shown)
    .map(({ r, shown }, i) => {
      const t = byId.get(r.teamId)!;
      return { rank: i + 1, teamId: t.id, name: t.name, shortName: t.shortName, city: t.city, colors: t.colors as string[], logoUrl: t.logoUrl ?? undefined, rating: Math.round(shown), played: r.played, wins: r.wins, losses: r.losses, ties: r.ties, lastChange: last.get(r.teamId) };
    });
}

async function lastChanges(teamIds: string[], ballType: BallKind) {
  const out = new Map<string, number>();
  if (!teamIds.length) return out;
  const rows = await prisma.clubRatingChange.findMany({ where: { teamId: { in: teamIds }, ballType }, orderBy: { at: 'desc' }, distinct: ['teamId'] });
  for (const r of rows) out.set(r.teamId, Math.round((r.after - r.before) * 10) / 10);
  return out;
}

export interface ClubRatingView {
  ballType: BallKind;
  rating: number;
  played: number;
  wins: number;
  losses: number;
  ties: number;
  provisional: boolean;
  /** Enough recent matches to appear in rankings. */
  ranked: boolean;
  rank?: { city?: number; region?: { id: string; name: string; rank: number }; country?: { name: string; rank: number } };
  history: { matchId: string; at: string; rating: number; change: number }[];
}

/** A club's ratings (tennis and leather) with its ranks and history. */
export async function clubRatingView(teamId: string, now = Date.now()): Promise<ClubRatingView[]> {
  const team = await prisma.team.findUnique({ where: { id: teamId }, select: { city: true } });
  if (!team) return [];
  const rows = await prisma.clubRating.findMany({ where: { teamId } });
  const regions = await prisma.region.findMany();
  const region = regions.find((r) => ((r.cities as string[]) ?? []).some((c) => c.toLowerCase() === team.city.trim().toLowerCase()));
  const out: ClubRatingView[] = [];
  for (const r of rows) {
    const ballType = r.ballType as BallKind;
    const changes = await prisma.clubRatingChange.findMany({ where: { teamId, ballType }, orderBy: { at: 'asc' } });
    const recent = changes.filter((c) => c.at.getTime() >= now - RATING.activeDays * DAY).length;
    const ranked = isRanked(recent);
    const rankIn = async (scope: RankingScope) => (await ranking(scope, ballType, now)).find((x) => x.teamId === teamId)?.rank;
    out.push({
      ballType,
      rating: Math.round(shownRating({ rating: r.rating, lastPlayedAt: r.lastPlayedAt.toISOString() }, now)),
      played: r.played,
      wins: r.wins,
      losses: r.losses,
      ties: r.ties,
      provisional: isProvisional(r.played),
      ranked,
      rank: ranked
        ? {
            city: await rankIn({ kind: 'city', city: team.city }),
            region: region ? { id: region.id, name: region.name, rank: (await rankIn({ kind: 'region', regionId: region.id })) ?? 0 } : undefined,
            country: region ? { name: region.country, rank: (await rankIn({ kind: 'country', country: region.country })) ?? 0 } : undefined,
          }
        : undefined,
      history: changes.map((c) => ({ matchId: c.matchId, at: c.at.toISOString(), rating: Math.round(c.after), change: Math.round((c.after - c.before) * 10) / 10 })),
    });
  }
  return out;
}

// -------------------------------------------------------------------------------- player form

const forms = new WeakMap<object, Map<string, PlayerForm>>();

/** Every player's form, from the matches the stats pages already replay (practice matches left out). */
export async function allPlayerForm(): Promise<Map<string, PlayerForm>> {
  const replays = await replayedMatches();
  const hit = forms.get(replays);
  if (hit) return hit;
  const innings = new Map<string, InningsSample[]>();
  const spells = new Map<string, SpellSample[]>();
  const push = <T,>(map: Map<string, T[]>, id: string, v: T) => (map.get(id) ?? map.set(id, []).get(id)!).push(v);
  for (const r of replays) {
    if (r.match.practice) continue;
    const runs = r.state.innings.reduce((s, i) => s + i.runs, 0);
    const balls = r.state.innings.reduce((s, i) => s + i.legalBalls, 0);
    if (!balls) continue;
    const matchRunsPerBall = runs / balls;
    const at = r.match.startsAt;
    for (const inn of r.state.innings) {
      for (const b of inn.batters) if (b.balls > 0 || b.out) push(innings, b.playerId, { at, runs: b.runs, balls: b.balls, matchRunsPerBall });
      for (const w of inn.bowlers) if (w.balls > 0) push(spells, w.playerId, { at, balls: w.balls, runs: w.runs, wickets: w.wickets, matchRunsPerBall });
    }
  }
  const out = new Map<string, PlayerForm>();
  for (const id of new Set([...innings.keys(), ...spells.keys()])) {
    const i = innings.get(id) ?? [];
    const s = spells.get(id) ?? [];
    out.set(id, { batting: battingForm(i), bowling: bowlingForm(s), innings: Math.min(i.length, 10), spells: Math.min(s.length, 10) });
  }
  forms.set(replays, out);
  return out;
}
