import express from 'express';
import { NOW_MAX } from '../../orchestrator/now/model';
import {
    listNow,
    NowConflictError,
    NowFileError,
    removeNow,
    saveNow,
    updateNow,
} from '../../orchestrator/now/store';
import type { RequireAuth } from './helpers';

const fail = (res: express.Response, e: unknown): void => {
    const status =
        e instanceof NowFileError
            ? 500
            : e instanceof NowConflictError
            ? 409
            : 400;
    res.status(status).json({ error: (e as Error).message });
};

const missing = (res: express.Response): void => {
    res.status(404).json({ error: 'Ce sujet a été retiré' });
};

/** « En ce moment » : GET/POST /now, PUT/DELETE /now/:id. */
export function nowRoutes(requireAuth: RequireAuth): express.Router {
    const router = express.Router();

    router.get('/now', requireAuth, (_req, res) => {
        try {
            res.json({ items: listNow(), max: NOW_MAX });
        } catch (e) {
            fail(res, e);
        }
    });

    router.post('/now', requireAuth, (req, res) => {
        try {
            res.status(201).json(saveNow(req.body));
        } catch (e) {
            fail(res, e);
        }
    });

    router.put('/now/:id', requireAuth, (req, res) => {
        try {
            const out = updateNow(String(req.params.id), req.body);
            if (out) res.json(out);
            else missing(res);
        } catch (e) {
            fail(res, e);
        }
    });

    router.delete('/now/:id', requireAuth, (req, res) => {
        try {
            if (removeNow(String(req.params.id))) res.json({ ok: true });
            else missing(res);
        } catch (e) {
            fail(res, e);
        }
    });

    return router;
}
