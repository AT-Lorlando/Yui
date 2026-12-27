// Collecte des sources du résumé des widgets : chaque section a son propre
// délai (2,5 s) et retombe à null en échec ou en retard, sans retarder les
// autres. Météo en cache 10 min (OpenWeatherMap/Open-Meteo bougent moins vite
// qu'on ne peut rafraîchir un widget). Lecture seule : aucun outil appelé ici
// n'agit sur la maison.

import * as fs from 'fs';
import { dataPath } from '@yui/shared';
import type { DayPlan } from '../schedule/dayPlan';
import { localYmd } from '../schedule/dayPlan';
import type { PointView } from '../point/view';
import type { TechoCard } from '../techo/cards';
import {
    buildWidgetSummary,
    type MailTriage,
    type SummaryParts,
    type WidgetSummary,
} from './summary';

export const SECTION_DEADLINE_MS = 2500;
export const WEATHER_TTL_MS = 10 * 60_000;
/** Au-delà, une météo en cache n'est plus servie même si la source tombe. */
export const WEATHER_STALE_MAX_MS = 60 * 60_000;

export interface WidgetSummaryDeps {
    /** Outils MCP en lecture (list_lights, list_doors, wiim_status…). */
    callTool: (
        name: string,
        args?: Record<string, unknown>,
    ) => Promise<unknown>;
    presenceState?: () => string;
    dayPlans?: (from: string, days: number) => Promise<DayPlan[]>;
    /** Vue d'agenda ; null = agenda illisible. */
    agenda?: (
        from: string,
        days: number,
    ) => Promise<Array<{ date: string; events: unknown[] }> | null>;
    wakeups?: () => NonNullable<SummaryParts['wakeups']>;
    timers?: () => unknown;
    parcels?: () => unknown[];
    mailTriage?: () => MailTriage | null;
    heldCount?: () => number;
    /** Cartes ouvertes de Techō ; lève si Techō est injoignable. */
    tasks?: () => Promise<TechoCard[]>;
    point?: () => Promise<PointView>;
    now?: () => Date;
}

/**
 * Jours d'agenda à lire : d'aujourd'hui à la fin du mois suivant (widget
 * Calendrier), plafonné à 62 (limite de `GET /calendar/agenda`).
 */
export function agendaWindowDays(now: Date): number {
    const end = new Date(now.getFullYear(), now.getMonth() + 2, 0);
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const days = Math.round((end.getTime() - start.getTime()) / 86400e3) + 1;
    return Math.min(62, Math.max(2, days));
}

/** Contenu brut de `timers.json` (écrit par mcp-timer) ; absent → []. */
export function readTimersFile(): unknown {
    const file = dataPath('timers.json');
    if (!fs.existsSync(file)) return [];
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
}

/** Résout `fn` en au plus `ms`, sinon null ; toute erreur → null. */
export async function withDeadline<T>(
    fn: () => Promise<T> | T,
    ms: number,
): Promise<T | null> {
    let tid: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
        tid = setTimeout(() => resolve(null), ms);
    });
    try {
        return await Promise.race([
            Promise.resolve()
                .then(fn)
                .catch(() => null),
            timeout,
        ]);
    } finally {
        if (tid) clearTimeout(tid);
    }
}

/** Fabrique le fournisseur du résumé (un cache météo par fournisseur). */
export function createWidgetSummaryProvider(
    deps: WidgetSummaryDeps,
    opts: { deadlineMs?: number; weatherTtlMs?: number } = {},
): () => Promise<WidgetSummary> {
    const deadline = opts.deadlineMs ?? SECTION_DEADLINE_MS;
    const weatherTtl = opts.weatherTtlMs ?? WEATHER_TTL_MS;
    let weatherCache: { at: number; value: SummaryParts['weather'] } | null =
        null;
    const clock = () => deps.now?.() ?? new Date();

    async function weather(nowMs: number): Promise<SummaryParts['weather']> {
        if (weatherCache && nowMs - weatherCache.at < weatherTtl)
            return weatherCache.value;
        const [current, forecast] = await Promise.all([
            withDeadline(() => deps.callTool('get_current_weather'), deadline),
            withDeadline(
                () => deps.callTool('get_forecast', { days: 7 }),
                deadline,
            ),
        ]);
        if (current && typeof current === 'object') {
            const value = { current, forecast };
            weatherCache = { at: nowMs, value };
            return value;
        }
        if (weatherCache && nowMs - weatherCache.at < WEATHER_STALE_MAX_MS)
            return weatherCache.value;
        return null;
    }

    return async () => {
        const now = clock();
        const nowMs = now.getTime();
        const today = localYmd(now);
        const tool = (name: string, args?: Record<string, unknown>) =>
            withDeadline(() => deps.callTool(name, args), deadline);
        const local = <T>(fn: (() => T) | undefined) =>
            fn ? withDeadline(() => fn(), deadline) : Promise.resolve(null);

        const [
            doors,
            lights,
            weatherPart,
            plans,
            agenda,
            spotify,
            wiim,
            wakeups,
            timers,
            parcels,
            triage,
            held,
            postits,
            doing,
            tasks,
            point,
        ] = await Promise.all([
            tool('list_doors'),
            tool('list_lights'),
            weather(nowMs),
            deps.dayPlans
                ? withDeadline(() => deps.dayPlans!(today, 2), deadline)
                : Promise.resolve(null),
            deps.agenda
                ? withDeadline(
                      () => deps.agenda!(today, agendaWindowDays(now)),
                      deadline,
                  )
                : Promise.resolve(null),
            tool('get_playback_state'),
            tool('wiim_status'),
            local(deps.wakeups),
            local(deps.timers),
            local(deps.parcels),
            local(deps.mailTriage),
            local(deps.heldCount),
            tool('list_postits'),
            tool('list_tasks', { state: 'in_progress', limit: 20 }),
            deps.tasks
                ? withDeadline(deps.tasks, deadline)
                : Promise.resolve(null),
            deps.point
                ? withDeadline(deps.point, deadline)
                : Promise.resolve(null),
        ]);

        let presence: string | null = null;
        try {
            presence = deps.presenceState?.() ?? null;
        } catch {
            presence = null;
        }

        return buildWidgetSummary(
            {
                presence,
                doors,
                lights,
                weather: weatherPart,
                plans: plans as DayPlan[] | null,
                agenda,
                wakeups: wakeups as SummaryParts['wakeups'],
                timers,
                parcels: parcels as unknown[] | null,
                player:
                    spotify === null && wiim === null
                        ? null
                        : { spotify, wiim },
                mail:
                    triage === null && held === null
                        ? null
                        : {
                              triage: triage as MailTriage | null,
                              held: held as number | null,
                          },
                todos:
                    postits === null && doing === null
                        ? null
                        : { postits, doing },
                tasks,
                point,
            },
            now,
        );
    };
}

let provider: (() => Promise<WidgetSummary>) | null = null;
export function setWidgetSummaryProvider(
    p: (() => Promise<WidgetSummary>) | null,
): void {
    provider = p;
}
export function getWidgetSummaryProvider():
    | (() => Promise<WidgetSummary>)
    | null {
    return provider;
}
