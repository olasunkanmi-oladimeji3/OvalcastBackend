// Downloads: a match's scorecard and ball-by-ball as CSV (anyone who can see the match), and a
// club's full export as Excel (its admins and Ovalcast staff).
import type { FastifyInstance, FastifyReply } from 'fastify';
import { prisma } from '~/db/client';
import { requireUser } from '~/lib/auth';
import { conflict, forbidden, notFound } from '~/lib/errors';
import { ballsCsv, clubExport, scorecardCsv } from '~/lib/exports';
import { isClubAdmin } from '~/lib/repo';
import { getMatch } from '~/services/matches';

const send = (reply: FastifyReply, file: { name: string; body: string | Buffer }, type: string) =>
  reply
    .header('content-type', type)
    .header('content-disposition', `attachment; filename="${file.name}"`)
    .header('cache-control', 'private, no-store')
    .send(file.body);

export async function exportRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>('/matches/:id/scorecard.csv', async (req, reply) => {
    const m = await getMatch(req.params.id);
    if (!m.battingFirstTeamId) throw conflict('The scorecard is ready once the match has started');
    return send(reply, await scorecardCsv(m, req.user), 'text/csv; charset=utf-8');
  });

  app.get<{ Params: { id: string } }>('/matches/:id/balls.csv', async (req, reply) => {
    const m = await getMatch(req.params.id);
    if (!m.battingFirstTeamId) throw conflict('Ball by ball is ready once the match has started');
    return send(reply, await ballsCsv(m, req.user), 'text/csv; charset=utf-8');
  });

  app.get<{ Params: { id: string } }>('/teams/:id/export.xlsx', async (req, reply) => {
    const user = requireUser(req);
    const team = await prisma.team.findUnique({ where: { id: req.params.id }, select: { id: true, adHoc: true } });
    if (!team || team.adHoc) throw notFound('Club');
    if (!isClubAdmin(user, team.id) && !user.staff) throw forbidden('Only the club’s admins can export its data');
    return send(reply, await clubExport(team.id), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  });
}
