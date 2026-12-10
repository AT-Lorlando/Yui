// Routes des sources d'agenda (Bearer par route, jamais en router.use) :
// sources (URL ICS toujours masquée, la forme masquée renvoyée par l'app garde
// l'URL réelle), renommages + aperçu, paires « ne pas fusionner », création et
// statut de l'agenda « Unifié ». Chaque modification passe par
// `service.mutate` (fichier écrit, vue reconstruite, écrivain relancé).

import express from 'express';
import {
    readSourcesConfig,
    SourcesFileError,
} from '../../orchestrator/calendarSources/store';
import {
    CalendarSource,
    maskUrl,
    normalizeRename,
    normalizeSource,
    normalizeUnmerge,
    normalizeEventName,
    sameGoogleCalendar,
    SourcesConfig,
} from '../../orchestrator/calendarSources/model';
import { renamePreview } from '../../orchestrator/calendarSources/rename';
import {
    CalendarSourcesService,
    getCalendarSourcesService,
    SourcesNotReadyError,
    SourceStatus,
} from '../../orchestrator/calendarSources/service';
import { getUnifiedWriter } from '../../orchestrator/calendarSources/unifiedSync';
import { localYmd } from '../../orchestrator/schedule/dayPlan';
import type { ToolsHandler } from '../InputSource';
import type { RequireAuth } from './helpers';
import { toolsCallTool } from './schedule';

export interface SourceView {
    id: string;
    name: string;
    color: string;
    role: CalendarSource['role'];
    kind: CalendarSource['kind'];
    calendarId?: string;
    /** Masquée (schéma + hôte + `/…`) : l'URL ICS est un secret. */
    url?: string;
    enabled: boolean;
    copyToUnified: boolean;
    isNew: boolean;
    status: SourceStatus;
}

class NotFound extends Error {}

const UNAVAILABLE = 'Agendas indisponibles';

function view(s: CalendarSource, svc: CalendarSourcesService): SourceView {
    const v: SourceView = {
        id: s.id,
        name: s.name,
        color: s.color,
        role: s.role,
        kind: s.kind,
        enabled: s.enabled,
        copyToUnified: s.copyToUnified,
        isNew: s.isNew === true,
        status: svc.statusOf(s.id),
    };
    if (s.calendarId !== undefined) v.calendarId = s.calendarId;
    if (s.url !== undefined) v.url = maskUrl(s.url);
    return v;
}

function statusFor(e: unknown): number {
    if (e instanceof NotFound) return 404;
    if (e instanceof SourcesFileError) return 500;
    if (e instanceof SourcesNotReadyError) return 503;
    return 400;
}

/** Message renvoyé : celui de la validation (jamais d'URL dedans). */
function fail(res: any, e: unknown): void {
    res.status(statusFor(e)).json({
        error: (e as Error)?.message ?? String(e),
    });
}

export function calendarSourcesRoutes(
    requireAuth: RequireAuth,
    toolsHandler?: ToolsHandler,
): express.Router {
    const r = express.Router();
    const callTool = toolsHandler ? toolsCallTool(toolsHandler) : null;
    let creatingUnified = false;

    const svcOr503 = (res: any): CalendarSourcesService | null => {
        const svc = getCalendarSourcesService();
        if (!svc) res.status(503).json({ error: UNAVAILABLE });
        return svc;
    };

    /** La liste Google sert au semis et à la validation des sources Google. */
    const ensureGoogle = async (svc: CalendarSourcesService) => {
        if (!svc.googleCalendars()) await svc.loadGoogleCalendars();
    };

    /** Config fraîche (semis compris) ; lève SourcesFileError. */
    const current = async (
        svc: CalendarSourcesService,
    ): Promise<SourcesConfig> => {
        await ensureGoogle(svc);
        return readSourcesConfig(svc.googleCalendars(), localYmd(new Date()))
            .config;
    };

    /** Modification ; une liste Google inconnue est relue une fois avant d'abandonner. */
    const mutate = async <T>(
        svc: CalendarSourcesService,
        fn: (cfg: SourcesConfig) => T,
    ): Promise<T> => {
        await ensureGoogle(svc);
        try {
            return svc.mutate(fn);
        } catch (e) {
            if (!(e instanceof SourcesNotReadyError)) throw e;
            await svc.loadGoogleCalendars();
            return svc.mutate(fn);
        }
    };

    const ctxOf = (svc: CalendarSourcesService, cfg: SourcesConfig) => ({
        sources: cfg.sources,
        google: svc.googleCalendars(),
        unifiedId: cfg.unified.calendarId,
    });

    // ── Sources ───────────────────────────────────────────────────────────────

    r.get('/calendar/sources', requireAuth, async (_req: any, res: any) => {
        const svc = svcOr503(res);
        if (!svc) return;
        try {
            const cfg = await current(svc);
            res.json({
                sources: cfg.sources.map((s) => view(s, svc)),
                unified: { ...cfg.unified },
            });
        } catch (e) {
            fail(res, e);
        }
    });

    r.post('/calendar/sources', requireAuth, async (req: any, res: any) => {
        const svc = svcOr503(res);
        if (!svc) return;
        try {
            const source = await mutate(svc, (cfg) => {
                const s = normalizeSource(req.body, ctxOf(svc, cfg));
                cfg.sources.push(s);
                return s;
            });
            res.status(201).json({ source: view(source, svc) });
            svc.refresh(source.id).catch(() => undefined);
        } catch (e) {
            fail(res, e);
        }
    });

    r.put('/calendar/sources/:id', requireAuth, async (req: any, res: any) => {
        const svc = svcOr503(res);
        if (!svc) return;
        const id = String(req.params.id);
        try {
            const source = await mutate(svc, (cfg) => {
                const i = cfg.sources.findIndex((s) => s.id === id);
                if (i < 0) throw new NotFound('Source introuvable');
                // Tout PUT efface « nouveau » (normalizeSource ne le recopie pas).
                const s = normalizeSource(req.body ?? {}, {
                    ...ctxOf(svc, cfg),
                    prev: cfg.sources[i],
                });
                cfg.sources[i] = s;
                return s;
            });
            res.json({ source: view(source, svc) });
        } catch (e) {
            fail(res, e);
        }
    });

    r.delete(
        '/calendar/sources/:id',
        requireAuth,
        async (req: any, res: any) => {
            const svc = svcOr503(res);
            if (!svc) return;
            const id = String(req.params.id);
            try {
                await mutate(svc, (cfg) => {
                    if (!cfg.sources.some((s) => s.id === id))
                        throw new NotFound('Source introuvable');
                    cfg.sources = cfg.sources.filter((s) => s.id !== id);
                    cfg.renames = cfg.renames.filter((x) => x.sourceId !== id);
                });
                res.json({ ok: true });
            } catch (e) {
                fail(res, e);
            }
        },
    );

    r.post(
        '/calendar/sources/:id/refresh',
        requireAuth,
        async (req: any, res: any) => {
            const svc = svcOr503(res);
            if (!svc) return;
            const id = String(req.params.id);
            try {
                const cfg = await current(svc);
                const s = cfg.sources.find((x) => x.id === id);
                if (!s || !(await svc.refresh(id)))
                    return res
                        .status(404)
                        .json({ error: 'Source introuvable' });
                res.json({ source: view(s, svc) });
            } catch (e) {
                fail(res, e);
            }
        },
    );

    r.get(
        '/calendar/sources/google',
        requireAuth,
        async (_req: any, res: any) => {
            const svc = svcOr503(res);
            if (!svc) return;
            try {
                const list = await svc.loadGoogleCalendars();
                if (!list)
                    return res
                        .status(503)
                        .json({ error: 'Agendas Google illisibles' });
                const cfg = readSourcesConfig(
                    list,
                    localYmd(new Date()),
                ).config;
                const unifiedId = cfg.unified.calendarId;
                const used = (id: string) =>
                    cfg.sources.some(
                        (s) =>
                            s.kind === 'google' &&
                            !!s.calendarId &&
                            sameGoogleCalendar(s.calendarId, id, list),
                    );
                res.json({
                    calendars: list
                        .filter(
                            (g) =>
                                // « Unifié » de cette instance ou de l'autre.
                                !g.unified &&
                                (!unifiedId ||
                                    !sameGoogleCalendar(g.id, unifiedId, list)),
                        )
                        .map((g) => ({ ...g, used: used(g.id) })),
                });
            } catch (e) {
                fail(res, e);
            }
        },
    );

    // ── Renommages ────────────────────────────────────────────────────────────

    r.get('/calendar/renames', requireAuth, async (_req: any, res: any) => {
        const svc = svcOr503(res);
        if (!svc) return;
        try {
            res.json({ renames: (await current(svc)).renames });
        } catch (e) {
            fail(res, e);
        }
    });

    r.post(
        '/calendar/renames/preview',
        requireAuth,
        async (req: any, res: any) => {
            const svc = svcOr503(res);
            if (!svc) return;
            try {
                const cfg = await current(svc);
                const rule = normalizeRename(req.body, cfg.sources, 'preview');
                const events = renamePreview(
                    rule,
                    svc.sourceOccurrences(rule.sourceId),
                    localYmd(new Date()),
                    10,
                ).map(({ date, start, from, to }) => ({
                    date,
                    start,
                    from,
                    to,
                }));
                res.json({ events });
            } catch (e) {
                fail(res, e);
            }
        },
    );

    r.post('/calendar/renames', requireAuth, async (req: any, res: any) => {
        const svc = svcOr503(res);
        if (!svc) return;
        try {
            const rename = await mutate(svc, (cfg) => {
                const body = { ...(req.body ?? {}) };
                delete body.id;
                const x = normalizeRename(body, cfg.sources);
                cfg.renames.push(x);
                return x;
            });
            res.status(201).json({ rename });
        } catch (e) {
            fail(res, e);
        }
    });

    r.put('/calendar/renames/:id', requireAuth, async (req: any, res: any) => {
        const svc = svcOr503(res);
        if (!svc) return;
        const id = String(req.params.id);
        try {
            const rename = await mutate(svc, (cfg) => {
                const i = cfg.renames.findIndex((x) => x.id === id);
                if (i < 0) throw new NotFound('Règle introuvable');
                const x = normalizeRename(req.body, cfg.sources, id);
                cfg.renames[i] = x;
                return x;
            });
            res.json({ rename });
        } catch (e) {
            fail(res, e);
        }
    });

    r.delete(
        '/calendar/renames/:id',
        requireAuth,
        async (req: any, res: any) => {
            const svc = svcOr503(res);
            if (!svc) return;
            const id = String(req.params.id);
            try {
                await mutate(svc, (cfg) => {
                    if (!cfg.renames.some((x) => x.id === id))
                        throw new NotFound('Règle introuvable');
                    cfg.renames = cfg.renames.filter((x) => x.id !== id);
                });
                res.json({ ok: true });
            } catch (e) {
                fail(res, e);
            }
        },
    );

    // ── Nom affiché d'un événement ────────────────────────────────────────────

    r.post('/calendar/names', requireAuth, async (req: any, res: any) => {
        const svc = svcOr503(res);
        if (!svc) return;
        try {
            const name = await mutate(svc, (cfg) => {
                const b = req.body ?? {};
                const n = normalizeEventName({
                    keys: b.keys,
                    date: b.date,
                    title: b.title,
                });
                // Un événement n'a qu'un nom : celui qui partage une clé est remplacé.
                const keys = new Set(n.keys);
                cfg.names = (cfg.names ?? []).filter(
                    (x) => !x.keys.some((k) => keys.has(k)),
                );
                cfg.names.push(n);
                return n;
            });
            res.status(201).json({ name });
        } catch (e) {
            fail(res, e);
        }
    });

    r.delete('/calendar/names/:id', requireAuth, async (req: any, res: any) => {
        const svc = svcOr503(res);
        if (!svc) return;
        const id = String(req.params.id);
        try {
            await mutate(svc, (cfg) => {
                const names = cfg.names ?? [];
                if (!names.some((x) => x.id === id))
                    throw new NotFound('Nom introuvable');
                cfg.names = names.filter((x) => x.id !== id);
            });
            res.json({ ok: true });
        } catch (e) {
            fail(res, e);
        }
    });

    // ── Ne pas fusionner ──────────────────────────────────────────────────────

    r.post('/calendar/unmerge', requireAuth, async (req: any, res: any) => {
        const svc = svcOr503(res);
        if (!svc) return;
        try {
            const pair = await mutate(svc, (cfg) => {
                const b = req.body ?? {};
                const p = normalizeUnmerge({ a: b.a, b: b.b, date: b.date });
                const had = cfg.unmerge.find((x) => x.id === p.id);
                if (had) return had;
                cfg.unmerge.push(p);
                return p;
            });
            res.status(201).json({ pair });
        } catch (e) {
            fail(res, e);
        }
    });

    r.delete(
        '/calendar/unmerge/:id',
        requireAuth,
        async (req: any, res: any) => {
            const svc = svcOr503(res);
            if (!svc) return;
            const id = String(req.params.id);
            try {
                await mutate(svc, (cfg) => {
                    if (!cfg.unmerge.some((x) => x.id === id))
                        throw new NotFound('Paire introuvable');
                    cfg.unmerge = cfg.unmerge.filter((x) => x.id !== id);
                });
                res.json({ ok: true });
            } catch (e) {
                fail(res, e);
            }
        },
    );

    // ── « Unifié » ────────────────────────────────────────────────────────────

    r.post(
        '/calendar/unified/create',
        requireAuth,
        async (_req: any, res: any) => {
            const svc = svcOr503(res);
            if (!svc) return;
            if (creatingUnified)
                return res
                    .status(409)
                    .json({ error: 'Création de « Unifié » déjà en cours' });
            creatingUnified = true;
            try {
                const cfg = await current(svc);
                if (!cfg.unified.enabled)
                    return res.status(409).json({
                        error: 'Écriture « Unifié » désactivée sur cette instance',
                    });
                if (cfg.unified.calendarId)
                    return res
                        .status(409)
                        .json({ error: 'Agenda Unifié déjà créé' });
                if (!callTool)
                    return res.status(503).json({ error: UNAVAILABLE });
                const made = (await callTool('create_calendar', {
                    name: 'Unifié',
                })) as { id?: unknown } | null;
                const calendarId =
                    made && typeof made.id === 'string' && made.id
                        ? made.id
                        : null;
                if (!calendarId)
                    return res
                        .status(502)
                        .json({ error: 'Agenda créé sans identifiant' });
                // mutate relance l'écrivain (onChange → request).
                await mutate(svc, (c) => {
                    c.unified.calendarId = calendarId;
                    // « Unifié » n'est jamais une source, même ajouté entre-temps.
                    c.sources = c.sources.filter(
                        (s) =>
                            !(
                                s.kind === 'google' &&
                                s.calendarId &&
                                sameGoogleCalendar(
                                    s.calendarId,
                                    calendarId,
                                    svc.googleCalendars(),
                                )
                            ),
                    );
                });
                res.status(201).json({ calendarId });
            } catch (e) {
                fail(res, e);
            } finally {
                creatingUnified = false;
            }
        },
    );

    r.get(
        '/calendar/unified/status',
        requireAuth,
        async (_req: any, res: any) => {
            const svc = svcOr503(res);
            if (!svc) return;
            try {
                const cfg = await current(svc);
                const names = new Map(cfg.sources.map((s) => [s.id, s.name]));
                res.json({
                    enabled: cfg.unified.enabled,
                    calendarId: cfg.unified.calendarId,
                    sync: getUnifiedWriter()?.status() ?? null,
                    pending: svc
                        .pendingSources()
                        .map((id) => names.get(id) ?? id),
                });
            } catch (e) {
                fail(res, e);
            }
        },
    );

    return r;
}
