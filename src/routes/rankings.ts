// Club rankings, a club's rating and squad power, and a match's power preview. All public.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { User } from '@/api/types';
import { bestXI, formProvisional, RATING, squadPower, winChance, type BallKind, type PlayerForm } from '@/engine';
import { prisma } from '~/db/client';
import { badRequest, notFound } from '~/lib/errors';
import { JUNIOR_NAME, nameHidden } from '~/lib/repo';
import { allPlayerForm, ballTypeOf, clubRatingView, ranking, type RankingScope } from '~/lib/rankings';
import { getMatch } from '~/services/matches';

const ballTypeQ = z.enum(['tennis', 'leather']).default('tennis');

/** A club's squad with each player's form, and the power of its strongest XI. */
async function squadOf(teamId: string, forms: Map<string, PlayerForm>, viewer?: User) {
  const players = await prisma.player.findMany({ where: { teamId, guest: false }, select: { id: true, teamId: true, name: true, role: true, minor: true, guardianConsent: true }, orderBy: { name: 'asc' } });
  const squad = players.map((p) => ({ id: p.id, name: nameHidden(p, viewer) ? JUNIOR_NAME : p.name, role: p.role, form: forms.get(p.id) }));
  const xi = bestXI(squad);
  return {
    power: squadPower(xi.map((p) => p.form)),
    bestXI: xi.map((p) => p.id),
    players: squad.map((p) => ({ playerId: p.id, name: p.name, role: p.role, batting: p.form?.batting, bowling: p.form?.bowling, innings: p.form?.innings ?? 0, spells: p.form?.spells ?? 0, provisional: !p.form || formProvisional(p.form) })),
  };
}

export async function rankingRoutes(app: FastifyInstance) {
  app.get('/rankings', async (req) => {
    const q = z.object({ ballType: ballTypeQ, scope: z.enum(['country', 'region', 'city']), country: z.string().optional(), regionId: z.string().optional(), city: z.string().optional() }).parse(req.query);
    let scope: RankingScope;
    if (q.scope === 'country') {
      if (!q.country) throw badRequest('Say which country');
      scope = { kind: 'country', country: q.country };
    } else if (q.scope === 'region') {
      if (!q.regionId) throw badRequest('Say which region');
      scope = { kind: 'region', regionId: q.regionId };
    } else {
      if (!q.city) throw badRequest('Say which city');
      scope = { kind: 'city', city: q.city };
    }
    return { ballType: q.ballType, minMatches: RATING.minActive, rows: await ranking(scope, q.ballType) };
  });

  app.get<{ Params: { id: string } }>('/teams/:id/rating', async (req) => {
    const team = await prisma.team.findUnique({ where: { id: req.params.id }, select: { id: true, adHoc: true } });
    if (!team) throw notFound('Club');
    if (team.adHoc) return { ratings: [], squad: undefined };
    return { ratings: await clubRatingView(team.id), squad: await squadOf(team.id, await allPlayerForm(), req.user) };
  });

  // Before a match: each side's rating and XI power, and the home side's chance of winning.
  app.get<{ Params: { id: string } }>('/matches/:id/preview', async (req) => {
    const m = await getMatch(req.params.id);
    if (!m.homeTeamId || !m.awayTeamId) return { available: false as const };
    const comp = m.competitionId ? await prisma.competition.findUnique({ where: { id: m.competitionId }, select: { ballType: true } }) : null;
    const ballType: BallKind = ballTypeOf(m, comp?.ballType);
    const forms = await allPlayerForm();
    const side = async (teamId: string) => {
      const rating = await prisma.clubRating.findUnique({ where: { teamId_ballType: { teamId, ballType } } });
      const xi = m.playingXI?.[teamId];
      const power = xi?.length ? squadPower(xi.map((id) => forms.get(id))) : (await squadOf(teamId, forms)).power;
      return { teamId, rating: Math.round(rating?.rating ?? RATING.start), provisional: !rating || rating.played < RATING.provisionalUnder, power, basis: xi?.length ? ('xi' as const) : ('squad' as const) };
    };
    const [home, away] = await Promise.all([side(m.homeTeamId), side(m.awayTeamId)]);
    return { available: true as const, ballType, home, away, homeWinChance: Math.round(winChance(home.rating, away.rating, home.power, away.power) * 100) };
  });
}
