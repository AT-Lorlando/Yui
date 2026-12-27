import express from 'express';
import Logger from '../../logger';
import {
    getPointService,
    PointActionError,
    PointNotFound,
    type PointService,
    type Seen,
} from '../../orchestrator/point/service';
import type { RequireAuth } from './helpers';

const TELL_MAX = 1000;
const KEY_MAX = 64;

function flag(body: unknown, key: string): boolean {
    const v = (body as Record<string, unknown> | undefined)?.[key];
    if (typeof v === 'boolean') return v;
    throw new PointActionError(`« ${key} » : true ou false attendu`, 400);
}

/** Ce que l'écran montrait : sans lui, « Effacer » enterrerait du non vu. */
function seen(body: unknown): Seen {
    const { at, ids } = (body ?? {}) as Record<string, unknown>;
    if (
        typeof at === 'number' &&
        Array.isArray(ids) &&
        ids.every((id): id is string => typeof id === 'string')
    )
        return { at, ids };
    throw new PointActionError(
        '« at » (nombre) et « ids » (identifiants affichés) attendus',
        400,
    );
}

function phrase(body: unknown): [text: string, key: string] {
    const { text, key } = (body ?? {}) as Record<string, unknown>;
    const said = typeof text === 'string' ? text.trim() : '';
    if (!said || said.length > TELL_MAX)
        throw new PointActionError(
            `Phrase vide ou trop longue (${TELL_MAX} caractères au plus)`,
            400,
        );
    if (typeof key !== 'string' || !key || key.length > KEY_MAX)
        throw new PointActionError(
            `« key » : de 1 à ${KEY_MAX} caractères attendus`,
            400,
        );
    return [said, key];
}

/** Le point : lire, refaire, effacer, cocher, trancher, dire, annuler. */
export function pointRoutes(requireAuth: RequireAuth): express.Router {
    const router = express.Router();
    const run =
        (act: (s: PointService, req: express.Request) => Promise<unknown>) =>
        async (req: express.Request, res: express.Response) => {
            const service = getPointService();
            if (!service) {
                res.status(503).json({ error: 'Point indisponible' });
                return;
            }
            try {
                res.json(await act(service, req));
            } catch (e) {
                const known =
                    e instanceof PointNotFound
                        ? 404
                        : e instanceof PointActionError
                        ? e.status
                        : null;
                if (!known) Logger.error(`[point] ${(e as Error).message}`);
                res.status(known ?? 500).json({
                    error: known ? (e as Error).message : 'Point en échec',
                });
            }
        };
    const id = (req: express.Request) => String(req.params.id);

    router.get(
        '/point',
        requireAuth,
        run((s) => s.view()),
    );
    router.post(
        '/point',
        requireAuth,
        run((s, req) => s.refresh({ all: req.body?.all === true })),
    );
    router.post(
        '/point/clear',
        requireAuth,
        run(async (s, req) => s.clear(seen(req.body))),
    );
    router.post(
        '/point/tell',
        requireAuth,
        run(async (s, req) => s.tell(...phrase(req.body))),
    );
    router.post(
        '/point/items/:id',
        requireAuth,
        run(async (s, req) => s.setDone(id(req), flag(req.body, 'done'))),
    );
    router.post(
        '/point/suggestions/:id',
        requireAuth,
        run(async (s, req) => s.decide(id(req), flag(req.body, 'accept'))),
    );
    router.post(
        '/point/changes/:id/undo',
        requireAuth,
        run((s, req) => s.undo(id(req))),
    );
    return router;
}
