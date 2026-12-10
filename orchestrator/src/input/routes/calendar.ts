import express from 'express';
import {
    eventMode,
    toAgendaEvent,
    type CallTool,
} from '../../orchestrator/agendaSecretary';
import { normalizeRule } from '../../orchestrator/calendarRules/model';
import { nextOccurrences } from '../../orchestrator/calendarRules/occurrences';
import {
    createRule,
    deleteRule,
    readRules,
    RulesFileError,
    updateRule,
} from '../../orchestrator/calendarRules/store';
import { getCalendarRulesSync } from '../../orchestrator/calendarRules/sync';
import type { UnifiedEvent } from '../../orchestrator/calendarSources/merge';
import type { CalendarSource } from '../../orchestrator/calendarSources/model';
import { getCalendarSourcesService } from '../../orchestrator/calendarSources/service';
import { unifiedToAgendaEvent } from '../../orchestrator/calendarSources/view';
import { addDays, localYmd } from '../../orchestrator/schedule/dayPlan';
import type { ToolsHandler } from '../InputSource';
import type { RequireAuth } from './helpers';
import { toolsCallTool } from './schedule';

/** Fichier de règles illisible = erreur serveur ; sinon corps invalide. */
const writeStatus = (e: unknown) => (e instanceof RulesFileError ? 500 : 400);

const WEEK_CAL_RE = /num[ée]ros de semaine/i;

interface AgendaItem {
    id: string;
    title: string;
    date: string;
    endDate: string | null;
    start: string | null;
    end: string | null;
    /** Durée en minutes (horaire) ; null en journée entière ou inconnue. */
    durationMin: number | null;
    allDay: boolean;
    calendar: string | null;
    calendarId: string | null;
    location: string | null;
    meetLink: string | null;
    mode: 'visio' | 'onsite' | 'unknown';
    ruleId: string | null;
    /** Noms des sources (ordre de la config) ; [] hors vue unifiée sans agenda. */
    sources: string[];
    sourceIds: string[];
    role: string | null;
    /** Couleur de la source gagnante (vue unifiée seulement). */
    color: string | null;
    /** Clés de toutes les occurrences (nom affiché) ; [] hors vue unifiée. */
    keys: string[];
    /** Titre d'origine si un nom affiché est posé, sinon null. */
    originalTitle: string | null;
    nameId: string | null;
    /** Précision pour le lecteur (trajet en train regroupé) ; null sinon. */
    note: string | null;
    /** Occurrences fusionnées ; [] pour un événement d'une seule source. */
    members: Array<{
        key: string;
        sourceId: string;
        source: string;
        title: string;
        date: string;
    }>;
}

const MAX_WINDOW_DAYS = 62;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

function isYmd(s: unknown): s is string {
    if (typeof s !== 'string' || !YMD.test(s)) return false;
    const d = new Date(`${s}T12:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Nombre de jours de from à to inclus. */
function spanDays(from: string, to: string): number {
    return (
        Math.round(
            (Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) /
                86_400_000,
        ) + 1
    );
}

/** Heure de fin HH:MM (jour suivant ramené à l'horloge). */
function endOf(
    start: string | null,
    durationMin: number | null,
): string | null {
    if (!start || durationMin === null || durationMin < 0) return null;
    const [h, m] = start.split(':').map(Number);
    const t = (((h * 60 + m + durationMin) % 1440) + 1440) % 1440;
    return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(
        t % 60,
    ).padStart(2, '0')}`;
}

function unifiedItem(u: UnifiedEvent, sources: CalendarSource[]): AgendaItem {
    const e = unifiedToAgendaEvent(u, sources);
    const byId = new Map(sources.map((s) => [s.id, s]));
    return {
        id: e.id,
        title: e.title,
        date: e.date,
        endDate: e.endDate,
        start: e.start,
        // Trajet Gmail : seule l'heure de départ est sûre.
        end:
            e.allDay || u.trip?.arrivalUnknown
                ? null
                : endOf(e.start, e.durationMin),
        durationMin: e.allDay ? null : e.durationMin,
        allDay: e.allDay,
        calendar: e.calendar ?? null,
        calendarId: e.calendarId ?? null,
        location: e.location,
        meetLink: e.meetLink ?? null,
        mode: eventMode(e),
        ruleId: e.ruleId ?? null,
        sources: e.sources,
        sourceIds: [...u.sourceIds],
        role: e.role,
        color: byId.get(u.winner.sourceId)?.color ?? null,
        keys: u.members.map((o) => o.key),
        originalTitle: u.originalTitle ?? null,
        nameId: u.nameId ?? null,
        note: u.trip ? u.description : null,
        members:
            u.members.length > 1
                ? u.members.map((o) => ({
                      key: o.key,
                      sourceId: o.sourceId,
                      source: byId.get(o.sourceId)?.name ?? o.sourceId,
                      title: o.title,
                      date: o.date,
                  }))
                : [],
    };
}

/** Répartit les événements sur les jours couverts, triés (journée entière d'abord). */
function fillDays(
    dates: string[],
    items: AgendaItem[],
): Array<{ date: string; events: AgendaItem[] }> {
    const byDate = new Map<string, AgendaItem[]>(dates.map((d) => [d, []]));
    for (const item of items) {
        if (item.calendar && WEEK_CAL_RE.test(item.calendar)) continue;
        const last =
            item.endDate && item.endDate > item.date ? item.endDate : item.date;
        for (const d of dates) {
            if (d < item.date || d > last) continue;
            const b = byDate.get(d)!;
            if (!b.some((x) => x.id === item.id)) b.push(item);
        }
    }
    const rank = (i: AgendaItem) => (i.allDay ? '' : i.start ?? '~');
    return dates.map((date) => ({
        date,
        events: byDate
            .get(date)!
            .sort((a, b) => rank(a).localeCompare(rank(b))),
    }));
}

export async function buildAgenda(
    callTool: CallTool | null,
    from: string,
    days: number,
): Promise<{
    days: Array<{ date: string; events: AgendaItem[] }>;
    calendarOk: boolean;
}> {
    const dates = Array.from({ length: days }, (_, i) => addDays(from, i));
    const to = dates[dates.length - 1];

    // Vue unifiée en mémoire (sources, renommage, fusion) dès qu'elle est
    // prête ; seul le passé (semaine en cours commencée lundi dernier) est lu
    // à la volée. Une lecture retombée sur l'instantané → calendarOk false.
    const svc = getCalendarSourcesService();
    if (svc?.ready()) {
        const { events, partial } = await svc.agendaWindow(from, to);
        const sources = svc.config().sources;
        return {
            days: fillDays(
                dates,
                events.map((u) => unifiedItem(u, sources)),
            ),
            calendarOk: !partial,
        };
    }

    const items: AgendaItem[] = [];
    let calendarOk = true;
    try {
        if (!callTool) throw new Error('agenda indisponible');
        const res = (await callTool('get_schedule', {
            startDate: from,
            endDate: to,
            maxResults: 250,
        })) as {
            days?: Array<Record<string, unknown>>;
            events?: unknown[];
        } | null;
        const emptyWindow =
            !!res &&
            !Array.isArray(res.days) &&
            Array.isArray(res.events) &&
            res.events.length === 0;
        if (!res || (!Array.isArray(res.days) && !emptyWindow))
            throw new Error('réponse invalide');
        for (const day of res.days ?? []) {
            const list = Array.isArray(day.events)
                ? (day.events as Array<Record<string, unknown>>)
                : [];
            for (const ev of list) {
                const e = toAgendaEvent(ev, String(day.date ?? ''));
                if (!e) continue;
                items.push({
                    id: e.id,
                    title: e.title,
                    date: e.date,
                    endDate: e.endDate,
                    start: e.start,
                    end: typeof ev.end === 'string' ? ev.end : null,
                    durationMin: e.allDay ? null : e.durationMin,
                    allDay: e.allDay,
                    calendar: e.calendar ?? null,
                    calendarId: e.calendarId ?? null,
                    location: e.location,
                    meetLink: e.meetLink ?? null,
                    mode: eventMode(e),
                    ruleId: e.ruleId ?? null,
                    sources: e.calendar ? [e.calendar] : [],
                    sourceIds: e.calendarId ? [e.calendarId] : [],
                    role: null,
                    color: null,
                    keys: [],
                    originalTitle: null,
                    nameId: null,
                    note: null,
                    members: [],
                });
            }
        }
    } catch {
        calendarOk = false;
        items.length = 0;
    }
    return { days: fillDays(dates, items), calendarOk };
}

export function calendarRoutes(
    requireAuth: RequireAuth,
    toolsHandler?: ToolsHandler,
): express.Router {
    const r = express.Router();
    const callTool = toolsHandler ? toolsCallTool(toolsHandler) : null;

    r.get('/calendar/rules', requireAuth, (_req: any, res: any) => {
        try {
            res.json({
                rules: readRules(),
                sync: getCalendarRulesSync()?.status() ?? null,
            });
        } catch (e: any) {
            res.status(500).json({ error: e.message });
        }
    });

    r.post('/calendar/rules/preview', requireAuth, (req: any, res: any) => {
        try {
            const today = localYmd(new Date());
            const rule = normalizeRule(req.body, { id: 'preview', today });
            res.json({ dates: nextOccurrences(rule, today, 6) });
        } catch (e: any) {
            res.status(400).json({ error: e.message });
        }
    });

    r.post('/calendar/rules/sync', requireAuth, async (_req: any, res: any) => {
        const sync = getCalendarRulesSync();
        if (!sync)
            return res
                .status(503)
                .json({ error: 'Synchronisation indisponible' });
        try {
            res.json(await sync.runOnce());
        } catch (e: any) {
            res.status(500).json({ error: e.message });
        }
    });

    r.post('/calendar/rules', requireAuth, (req: any, res: any) => {
        try {
            const rule = createRule(req.body);
            getCalendarRulesSync()?.request();
            res.status(201).json({ rule });
        } catch (e: any) {
            res.status(writeStatus(e)).json({ error: e.message });
        }
    });

    r.put('/calendar/rules/:id', requireAuth, (req: any, res: any) => {
        try {
            const rule = updateRule(String(req.params.id), req.body);
            if (!rule)
                return res.status(404).json({ error: 'Règle introuvable' });
            getCalendarRulesSync()?.request();
            res.json({ rule });
        } catch (e: any) {
            res.status(writeStatus(e)).json({ error: e.message });
        }
    });

    r.delete('/calendar/rules/:id', requireAuth, (req: any, res: any) => {
        try {
            if (!deleteRule(String(req.params.id)))
                return res.status(404).json({ error: 'Règle introuvable' });
            getCalendarRulesSync()?.request();
            res.json({ ok: true });
        } catch (e: any) {
            res.status(500).json({ error: e.message });
        }
    });

    r.get('/calendar/agenda', requireAuth, async (req: any, res: any) => {
        const q = req.query ?? {};
        let from = localYmd(new Date());
        let days: number;
        if (q.from !== undefined || q.to !== undefined) {
            if (!isYmd(q.from) || !isYmd(q.to))
                return res
                    .status(400)
                    .json({ error: 'from et to requis (AAAA-MM-JJ)' });
            if (q.to < q.from)
                return res
                    .status(400)
                    .json({ error: 'to doit être après from' });
            days = spanDays(q.from, q.to);
            if (days > MAX_WINDOW_DAYS)
                return res.status(400).json({
                    error: `Fenêtre de ${MAX_WINDOW_DAYS} jours au plus`,
                });
            from = q.from;
        } else {
            days = q.days === undefined ? 14 : Number(q.days);
            if (!Number.isInteger(days) || days < 1 || days > 31) {
                return res
                    .status(400)
                    .json({ error: 'days doit être entre 1 et 31' });
            }
        }
        try {
            res.json(await buildAgenda(callTool, from, days));
        } catch (e: any) {
            res.status(500).json({ error: e.message });
        }
    });

    return r;
}
