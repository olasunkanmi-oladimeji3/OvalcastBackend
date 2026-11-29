// Downloads: a match's scorecard and every ball as CSV files.

import type { Match, User } from '@/api/types';
import { activeEvents, deliveryRuns, isLegal, replay, type BallEvent, type MatchSetup } from '@/engine';
import writeXlsxFile, { type SheetData } from 'write-excel-file/node';
import { prisma } from '~/db/client';
import { allPlayerForm, clubRatingView } from '~/lib/rankings';
import { JUNIOR_NAME, nameHidden, toMatch } from '~/lib/repo';
import { ballEventsFor, setupFor } from '~/services/matches';
import { aggregate, replayedMatches } from '~/services/stats';

/** One CSV cell: quoted when needed, and text that a spreadsheet would run as a formula is made plain. */
export function cell(v: unknown): string {
  if (v === undefined || v === null) return '';
  let s = String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const csv = (rows: unknown[][]) => rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';

const overs = (balls: number, perOver: number) => `${Math.floor(balls / perOver)}.${balls % perOver}`;
const rate = (runs: number, balls: number, per: number) => (balls ? ((runs / balls) * per).toFixed(2) : '');

/** A filename like "lekki-v-ikoyi-2026-11-29-scorecard.csv". */
export function fileName(match: Match, setup: MatchSetup, what: string) {
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `${slug(setup.teams[0].shortName || setup.teams[0].name)}-v-${slug(setup.teams[1].shortName || setup.teams[1].name)}-${match.startsAt.slice(0, 10)}-${what}.csv`;
}

async function load(match: Match) {
  const [setup, events] = await Promise.all([setupFor(match), ballEventsFor(match.id)]);
  return { setup, events, state: replay(setup, events) };
}

/** Names for the file: protected juniors show as "Junior player" unless the viewer may see them. */
async function namer(setup: MatchSetup, viewer?: User) {
  const names = new Map(setup.teams.flatMap((t) => [...t.players, ...(t.substitutes ?? [])].map((p) => [p.id, p.name] as const)));
  const juniors = await prisma.player.findMany({ where: { id: { in: [...names.keys()] }, minor: true, guardianConsent: false }, select: { id: true, teamId: true, minor: true, guardianConsent: true } });
  for (const j of juniors) if (nameHidden(j, viewer)) names.set(j.id, JUNIOR_NAME);
  const teamName = new Map(setup.teams.map((t) => [t.id, t.name]));
  return { player: (id?: string) => (id ? (names.get(id) ?? 'Unknown player') : ''), team: (id: string) => teamName.get(id) ?? '' };
}

/** The scorecard: batting, extras, total and bowling for each innings, under a short match header. */
export async function scorecardCsv(match: Match, viewer?: User): Promise<{ name: string; body: string }> {
  const { setup, state } = await load(match);
  const n = await namer(setup, viewer);
  const bpo = setup.conditions.ballsPerOver;
  const rows: unknown[][] = [
    ['Match', `${setup.teams[0].name} v ${setup.teams[1].name}`],
    ['Date', match.startsAt.slice(0, 10)],
    ['Venue', match.venue],
    ['Result', match.result?.text ?? (match.status === 'completed' ? 'Completed' : 'In progress')],
    [],
    ['Innings', 'Team', 'Section', 'Player', 'How out', 'Runs', 'Balls', '4s', '6s', 'Strike rate', 'Overs', 'Maidens', 'Runs conceded', 'Wickets', 'Economy', 'Wides', 'No balls', 'Dots'],
  ];
  for (const inn of state.innings) {
    const team = n.team(inn.battingTeamId);
    for (const b of [...inn.batters].sort((x, y) => x.order - y.order)) {
      rows.push([inn.number, team, 'Batting', n.player(b.playerId), b.out?.text ?? 'not out', b.runs, b.balls, b.fours, b.sixes, b.balls ? ((b.runs / b.balls) * 100).toFixed(1) : '']);
    }
    const e = inn.extras;
    const extras = e.wide + e.noBall + e.bye + e.legBye + e.penalty;
    rows.push([inn.number, team, 'Extras', `wides ${e.wide}, no balls ${e.noBall}, byes ${e.bye}, leg byes ${e.legBye}, penalty ${e.penalty}`, '', extras]);
    rows.push([inn.number, team, 'Total', `${inn.runs}/${inn.wickets}`, '', inn.runs, '', '', '', rate(inn.runs, inn.legalBalls, 100), overs(inn.legalBalls, bpo)]);
    for (const w of inn.bowlers) {
      rows.push([inn.number, n.team(inn.bowlingTeamId), 'Bowling', n.player(w.playerId), '', '', '', '', '', '', overs(w.balls, bpo), w.maidens, w.runs, w.wickets, rate(w.runs, w.balls, bpo), w.wides, w.noBalls, w.dots]);
    }
  }
  return { name: fileName(match, setup, 'scorecard'), body: csv(rows) };
}

const EXTRA_NAME: Record<string, string> = { wide: 'Wide', noBall: 'No ball', bye: 'Bye', legBye: 'Leg bye', penalty: 'Penalty' };

/** Every ball in order, with the score after it. */
export async function ballsCsv(match: Match, viewer?: User): Promise<{ name: string; body: string }> {
  const { setup, events } = await load(match);
  const n = await namer(setup, viewer);
  const bpo = setup.conditions.ballsPerOver;
  const rows: unknown[][] = [['Innings', 'Over', 'Ball', 'Batter', 'Non-striker', 'Bowler', 'Bat runs', 'Extra', 'Extra runs', 'Total runs', 'Wicket', 'Player out', 'Fielder', 'Score after']];
  const score = new Map<number, { runs: number; wickets: number; legal: number }>();
  for (const e of activeEvents(events) as BallEvent[]) {
    const s = score.get(e.innings) ?? { runs: 0, wickets: 0, legal: 0 };
    const over = Math.floor(s.legal / bpo) + 1;
    const ball = (s.legal % bpo) + 1;
    const total = deliveryRuns(e, setup);
    s.runs += total;
    if (e.wicket && e.wicket.kind !== 'retiredHurt') s.wickets += 1;
    if (isLegal(e)) s.legal += 1;
    score.set(e.innings, s);
    rows.push([e.innings, over, ball, n.player(e.strikerId), n.player(e.nonStrikerId), n.player(e.bowlerId), e.bat, e.extra ? EXTRA_NAME[e.extra.kind] : '', e.extra?.runs ?? '', total, e.wicket ? e.wicket.kind : '', n.player(e.wicket?.playerOutId), n.player(e.wicket?.fielderId), `${s.runs}/${s.wickets}`]);
  }
  return { name: fileName(match, setup, 'ball-by-ball'), body: csv(rows) };
}

// ------------------------------------------------------------------------------ club export

const RESULT_WORD = (m: Match, teamId: string) => {
  const r = m.result;
  if (!r) return m.status === 'abandoned' ? 'Abandoned' : '';
  if (r.outcome === 'win' || r.outcome === 'walkover') return r.winnerTeamId === teamId ? 'Won' : 'Lost';
  return { tie: 'Tied', noResult: 'No result', abandoned: 'Abandoned', cancelled: 'Cancelled', doubleForfeit: 'Both forfeited' }[r.outcome as string] ?? r.outcome;
};

const bold = (value: string) => ({ value, fontWeight: 'bold' as const });

/** Everything a club admin needs to keep: results, player stats, ranking history and the squad, as one Excel file. */
export async function clubExport(teamId: string): Promise<{ name: string; body: Buffer }> {
  const team = await prisma.team.findUniqueOrThrow({ where: { id: teamId } });
  const raw = await prisma.match.findMany({ where: { OR: [{ homeTeamId: teamId }, { awayTeamId: teamId }], practice: false, draft: false, status: { in: ['completed', 'abandoned'] } }, orderBy: { startsAt: 'asc' } });
  const matches = raw.map(toMatch);
  const otherIds = [...new Set(matches.map((m) => (m.homeTeamId === teamId ? m.awayTeamId : m.homeTeamId)))];
  const teamNames = new Map((await prisma.team.findMany({ where: { id: { in: otherIds } }, select: { id: true, name: true } })).map((t) => [t.id, t.name]));
  const compIds = [...new Set(matches.map((m) => m.competitionId).filter((c): c is string => !!c))];
  const comps = new Map((await prisma.competition.findMany({ where: { id: { in: compIds } }, select: { id: true, name: true, season: true } })).map((c) => [c.id, `${c.name} ${c.season}`]));
  const changes = await prisma.clubRatingChange.findMany({ where: { teamId }, orderBy: { at: 'asc' } });
  const afterMatch = new Map(changes.map((c) => [c.matchId, c]));

  const score = (m: Match, id: string) => {
    const s = m.scores.find((x) => x.teamId === id);
    return s ? `${s.runs}/${s.wickets}` : '';
  };
  const results = [
    [bold('Date'), bold('Competition'), bold('Opponent'), bold('Home or away'), bold('Result'), bold('How'), bold('Club score'), bold('Opponent score'), bold('Rating after')],
    ...matches.map((m) => {
      const opp = m.homeTeamId === teamId ? m.awayTeamId : m.homeTeamId;
      const c = afterMatch.get(m.id);
      return [new Date(m.startsAt), m.competitionId ? (comps.get(m.competitionId) ?? '') : 'Friendly', teamNames.get(opp) ?? '', m.homeTeamId === teamId ? 'Home' : 'Away', RESULT_WORD(m, teamId), m.result?.text ?? '', score(m, teamId), score(m, opp), c ? Math.round(c.after) : null];
    }),
  ];

  const players = await prisma.player.findMany({ where: { teamId, guest: false }, orderBy: { name: 'asc' } });
  const ids = new Set(matches.map((m) => m.id));
  const figures = aggregate((await replayedMatches()).filter((r) => ids.has(r.match.id)));
  const forms = await allPlayerForm();
  const stats = [
    [bold('Player'), bold('Matches'), bold('Innings'), bold('Runs'), bold('Average'), bold('Strike rate'), bold('High score'), bold('50s'), bold('100s'), bold('4s'), bold('6s'), bold('Overs'), bold('Wickets'), bold('Economy'), bold('Best'), bold('Catches'), bold('Run outs'), bold('Stumpings'), bold('Batting form'), bold('Bowling form')],
    ...players.map((p) => {
      const f = figures.get(p.id);
      const form = forms.get(p.id);
      const outs = f ? f.innings - f.notOuts : 0;
      return [
        p.name,
        f?.matches ?? 0,
        f?.innings ?? 0,
        f?.runs ?? 0,
        f && outs > 0 ? Math.round((f.runs / outs) * 10) / 10 : null,
        f && f.balls ? Math.round((f.runs / f.balls) * 1000) / 10 : null,
        f?.high ?? 0,
        f?.fifties ?? 0,
        f?.hundreds ?? 0,
        f?.fours ?? 0,
        f?.sixes ?? 0,
        f && f.ballsBowled ? `${Math.floor(f.ballsBowled / 6)}.${f.ballsBowled % 6}` : '',
        f?.wickets ?? 0,
        f && f.ballsBowled ? Math.round((f.runsConceded / f.ballsBowled) * 600) / 100 : null,
        f?.best ? `${f.best.wickets}/${f.best.runs}` : '',
        f?.catches ?? 0,
        f?.runOuts ?? 0,
        f?.stumpings ?? 0,
        form?.batting ?? null,
        form?.bowling ?? null,
      ];
    }),
  ];

  const views = await clubRatingView(teamId);
  const ranking: unknown[][] = [];
  for (const v of views) {
    const where = [v.rank?.city ? `#${v.rank.city} in ${team.city}` : '', v.rank?.region ? `#${v.rank.region.rank} in ${v.rank.region.name}` : '', v.rank?.country ? `#${v.rank.country.rank} in ${v.rank.country.name}` : ''].filter(Boolean).join(', ');
    ranking.push([bold(`${v.ballType === 'tennis' ? 'Tennis' : 'Leather'}-ball rating`), v.rating, v.provisional ? 'Provisional' : '', where || 'Not ranked yet']);
  }
  ranking.push([]);
  ranking.push([bold('Date'), bold('Ball'), bold('Opponent'), bold('Rating before'), bold('Rating after'), bold('Change')]);
  const byId = new Map(matches.map((m) => [m.id, m]));
  for (const c of changes) {
    const m = byId.get(c.matchId);
    const opp = m ? (m.homeTeamId === teamId ? m.awayTeamId : m.homeTeamId) : undefined;
    ranking.push([c.at, c.ballType === 'tennis' ? 'Tennis' : 'Leather', opp ? (teamNames.get(opp) ?? '') : '', Math.round(c.before), Math.round(c.after), Math.round((c.after - c.before) * 10) / 10]);
  }

  const regs = await prisma.registration.findMany({ where: { teamId, status: 'active' }, select: { playerId: true, competitionId: true } });
  const regComps = new Map((await prisma.competition.findMany({ where: { id: { in: [...new Set(regs.map((r) => r.competitionId))] } }, select: { id: true, name: true, season: true } })).map((c) => [c.id, `${c.name} ${c.season}`]));
  const ROLE: Record<string, string> = { batter: 'Batter', bowler: 'Bowler', allRounder: 'All-rounder', keeper: 'Wicketkeeper' };
  const squad = [
    [bold('Player'), bold('Role'), bold('Bats'), bold('Bowls'), bold('Under 18'), bold('Has an Ovalcast account'), bold('Registered for')],
    ...players.map((p) => [p.name, ROLE[p.role] ?? p.role, p.battingHand === 'L' ? 'Left' : 'Right', p.bowlingStyle ?? '', p.minor ? 'Yes' : 'No', p.claimedByUserId ? 'Yes' : 'No', regs.filter((r) => r.playerId === p.id).map((r) => regComps.get(r.competitionId) ?? '').join(', ')]),
  ];

  const sheet = (name: string, data: unknown[][], widths: number[]) => ({ sheet: name, data: data as SheetData, columns: widths.map((width) => ({ width })), stickyRowsCount: 1 });
  const body = await writeXlsxFile([
    { ...sheet('Results', results, [12, 28, 26, 12, 10, 30, 12, 14, 12]), dateFormat: 'yyyy-mm-dd' },
    sheet('Player stats', stats, [26, ...Array(19).fill(11)]),
    { ...sheet('Ranking history', ranking, [22, 10, 26, 14, 12, 10]), stickyRowsCount: 0, dateFormat: 'yyyy-mm-dd' },
    sheet('Squad', squad, [26, 14, 8, 18, 10, 22, 40]),
  ]).toBuffer();
  const slug = team.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return { name: `${slug}-ovalcast-export-${new Date().toISOString().slice(0, 10)}.xlsx`, body };
}
