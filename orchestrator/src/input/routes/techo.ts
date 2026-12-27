// Échéances Techō pour l'app (agenda) : lues à la demande, jamais en cache.
// 200 {available:false, reason} quand Techō n'est pas configuré ou ne gère pas
// encore les échéances : l'agenda s'affiche sans bandeau, sans erreur.
import express from 'express';
import { completeCard, fetchDueCards } from '../../orchestrator/techo/client';
import type { RequireAuth } from './helpers';

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 62;

function span(from: string, to: string): number {
    return (
        Math.round(
            (Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) /
                86_400_000,
        ) + 1
    );
}

export function techoRoutes(requireAuth: RequireAuth): express.Router {
    const r = express.Router();

    r.get('/techo/due', requireAuth, async (req: any, res: any) => {
        const from = String(req.query.from ?? '');
        const to = String(req.query.to ?? from);
        if (!YMD.test(from) || !YMD.test(to) || to < from)
            return res
                .status(400)
                .json({ error: 'from/to invalides (AAAA-MM-JJ)' });
        if (span(from, to) > MAX_DAYS)
            return res
                .status(400)
                .json({ error: `plage limitée à ${MAX_DAYS} jours` });
        const overdue = req.query.overdue === 'true';
        const out = await fetchDueCards({ from, to, overdue });
        if (out.ok) return res.json({ available: true, cards: out.value });
        if (out.reason === 'error')
            return res.status(502).json({ error: out.message });
        res.json({ available: false, reason: out.reason, cards: [] });
    });

    r.post(
        '/techo/cards/:id/complete',
        requireAuth,
        async (req: any, res: any) => {
            const done = req.body?.done !== false;
            const out = await completeCard(String(req.params.id), done);
            if (out.ok) return res.json({ card: out.value });
            const status = { off: 503, missing: 404 }[out.reason as string];
            res.status(status ?? 502).json({ error: out.message });
        },
    );

    return r;
}
