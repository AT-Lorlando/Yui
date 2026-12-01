// Widgets Android : un seul appel compact, lecture seule (Bearer par route,
// jamais en router.use — le router est monté sur '/').
import express from 'express';
import Logger from '../../logger';
import { getWidgetSummaryProvider } from '../../orchestrator/widgets/provider';
import type { RequireAuth } from './helpers';

export function widgetRoutes(requireAuth: RequireAuth): express.Router {
    const r = express.Router();

    r.get('/widgets/summary', requireAuth, async (_req: any, res: any) => {
        const provider = getWidgetSummaryProvider();
        if (!provider)
            return res.status(503).json({ error: 'Résumé indisponible' });
        try {
            res.set('Cache-Control', 'no-store');
            res.json(await provider());
        } catch (e: any) {
            // Les sections échouent seules ; ici seul un bug d'assemblage.
            Logger.error(`[widgets] résumé : ${e?.message ?? e}`);
            res.status(500).json({ error: 'Résumé en échec' });
        }
    });

    return r;
}
