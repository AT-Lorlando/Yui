// Résumé compact des widgets Android (GET /widgets/summary) — construction
// PURE à partir des sources brutes. Chaque section est indépendante : une
// source absente (null, en échec ou trop lente) ou malformée donne `null`
// pour SA section seulement, jamais une exception, ET la nomme dans `failed` :
// le widget garde alors sa dernière valeur de cette section. Une section null
// HORS `failed` veut dire « rien à signaler » (réveil désactivé, aucune
// porte…) : le widget efface l'ancienne valeur.

import { frenchHolidays } from '../schedule/holidays';
import {
    addDays,
    DEFAULT_BACK,
    DEFAULT_LEAVE,
    localYmd,
    type DayPlan,
} from '../schedule/dayPlan';
import type { PointView } from '../point/view';
import { isTask, isUrgent, sortTasks, type TechoCard } from '../techo/cards';
import { clipWords } from '../text';

/** Résumé du courrier, sans analyse LLM (`getTriageSummary`). */
export interface MailTriage {
    pendingCount?: number;
    actions?: Array<{ subject: string; from: string }>;
}

/** Sources brutes, telles que les rendent les outils / stores. */
export interface SummaryParts {
    presence: string | null;
    /** Résultat brut de `list_doors`. */
    doors: unknown;
    /** Résultat brut de `list_lights`. */
    lights: unknown;
    /** `get_current_weather` + `get_forecast` bruts. */
    weather: { current: unknown; forecast: unknown } | null;
    /** Plans d'aujourd'hui et demain (`getDayPlans`). */
    plans: DayPlan[] | null;
    /** Vue d'agenda unifiée (`GET /calendar/agenda`) ; null = agenda KO. */
    agenda: Array<{ date: string; events: unknown[] }> | null;
    /** Prochaines occurrences de réveil (nom résolu, montée de lumière). */
    wakeups: Array<{
        at: number;
        name: string;
        source: string;
        room?: string | null;
        rampMin?: number | null;
        brief?: boolean;
    }> | null;
    /** Contenu brut de `timers.json`. */
    timers: unknown;
    /** `listParcels()`. */
    parcels: unknown[] | null;
    /** `get_playback_state` (Spotify) + `wiim_status` bruts. */
    player: { spotify: unknown; wiim: unknown } | null;
    /** Résumé du courrier (sans analyse LLM) + nombre de retenus. */
    mail: {
        triage: MailTriage | null;
        held: number | null;
    } | null;
    /** `list_postits` + `list_tasks {state:'in_progress'}` bruts (Yoji). */
    todos?: { postits: unknown; doing: unknown } | null;
    /** Cartes ouvertes de Techō ; null = Techō injoignable. */
    tasks?: TechoCard[] | null;
    /** Le point de la secrétaire, tel que la page le montre. */
    point?: PointView | null;
}

export type WeatherIcon =
    | 'storm'
    | 'snow'
    | 'rain'
    | 'fog'
    | 'cloud'
    | 'sun'
    | 'cloud-sun';

export interface WidgetEvent {
    title: string;
    start: string | null;
    end: string | null;
    allDay: boolean;
    mode: 'visio' | 'onsite' | 'unknown';
    ruleId: string | null;
}

export interface WidgetDay {
    date: string;
    kind: 'onsite' | 'remote' | 'off';
    reason: DayPlan['reason'];
    label: string;
    start: string | null;
    end: string | null;
    events: WidgetEvent[];
    /** Événements à venir au-delà de la borne (« +N autres »). */
    more: number;
    /** false = agenda illisible : `events` vide ne veut pas dire « rien ». */
    agendaOk: boolean;
}

export interface WidgetPlayer {
    controller: 'spotify' | 'wiim' | 'idle';
    playing: boolean;
    title: string | null;
    artist: string | null;
    album: string | null;
    art: string | null;
    source: string;
    volume: number | null;
}

export type SummarySection =
    | 'presence'
    | 'door'
    | 'lights'
    | 'weather'
    | 'days'
    | 'wakeup'
    | 'timers'
    | 'parcels'
    | 'player'
    | 'mail'
    | 'agenda'
    | 'month'
    | 'todos'
    | 'tasks'
    | 'point';

export interface WidgetSummary {
    generatedAt: string;
    /** Sections dont la source a échoué (délai, erreur, données illisibles). */
    failed: SummarySection[];
    presence: { state: 'home' | 'away' | 'unknown' } | null;
    door: { id: number; name: string | null; state: string } | null;
    lights: { on: number; total: number; rooms: string[] } | null;
    weather: {
        temp: number;
        icon: WeatherIcon;
        text: string;
        min: number | null;
        max: number | null;
        /** Prévisions à partir d'aujourd'hui (≤ MAX_FORECAST jours). */
        forecast?: WidgetForecastDay[];
    } | null;
    days: WidgetDay[] | null;
    wakeup: {
        at: string;
        name: string;
        source: string;
        /** Pièce de la montée de lumière ; null = pas de lumière. */
        room?: string | null;
        rampMin?: number | null;
        brief?: boolean;
    } | null;
    timers: Array<{
        id: string;
        label: string;
        firesAt: number;
        room: string | null;
    }> | null;
    parcels: Array<{
        id: string;
        label: string;
        status: string;
        at: string;
        eta: string | null;
    }> | null;
    player: WidgetPlayer | null;
    mail: {
        flagged: Array<{ from: string; subject: string }>;
        /** Signalés au-delà de `MAX_FLAGGED` (non envoyés). */
        more: number;
        newSenders: number;
        held: number;
    } | null;
    /** 7 jours d'agenda à partir d'aujourd'hui (widget Agenda). */
    agenda?: {
        ok: boolean;
        days: Array<{
            date: string;
            events: WidgetAgendaEvent[];
            more: number;
        }>;
    } | null;
    /** Nombre d'événements par jour (widget Calendrier) + fériés. */
    month?: {
        from: string;
        to: string;
        ok: boolean;
        counts: Record<string, number>;
        /** ≤ MAX_MONTH_EVENTS_PER_DAY titres par jour ; le reste = counts − longueur. */
        events: Record<string, WidgetMonthEvent[]>;
        holidays: Record<string, string>;
    } | null;
    /** Tâches Techō : en retard, urgentes, datées, puis les autres. */
    tasks?: {
        items: Array<{
            id: string;
            title: string;
            dueDate: string | null;
            dueTime: string | null;
            urgent: boolean;
        }>;
        more: number;
    } | null;
    /** Point de la secrétaire ; null = pas de point en cours. */
    point?: {
        at: string;
        headline: string;
        /** « À traiter » puis « À venir ». */
        items: Array<{
            id: string;
            kind: string;
            title: string;
            /** Brutes : « demain » ou « en retard » se dit au moment d'afficher,
             *  le résumé peut dater d'hier. */
            date: string | null;
            time: string | null;
            urgent: boolean;
        }>;
        more: number;
        suggestions: number;
        /** Sources illisibles, en clair. */
        failed: string[];
    } | null;
    /** Post-its et tâches en cours de Yoji (widget À faire des anciens APK). */
    todos?: {
        postits: Array<{ id: string; title: string; ageDays: number }>;
        postitsMore: number;
        doing: Array<{ id: string; title: string; project: string | null }>;
        doingMore: number;
    } | null;
}

export interface WidgetForecastDay {
    date: string;
    min: number | null;
    max: number | null;
    icon: WeatherIcon;
    text: string;
    rain: number | null;
}

export interface WidgetAgendaEvent {
    title: string;
    start: string | null;
    end: string | null;
    allDay: boolean;
    mode: 'visio' | 'onsite' | 'unknown';
    /** Couleur de la source (#rrggbb) ; null si inconnue. */
    color: string | null;
}

export const MAX_EVENTS_PER_DAY = 8;
export interface WidgetMonthEvent {
    title: string;
    /** Couleur de la source (#rrggbb) ; null si inconnue. */
    color: string | null;
    allDay: boolean;
}

export const AGENDA_DAYS = 7;
export const MAX_MONTH_EVENTS_PER_DAY = 3;
export const MAX_AGENDA_EVENTS_PER_DAY = 6;
export const MAX_FORECAST = 6;
export const MAX_POSTITS = 12;
export const MAX_DOING = 6;
export const MAX_TASKS = 12;
export const MAX_POINT_ITEMS = 8;
/** Places gardées pour « À venir » : dix tâches ne cachent pas un rendez-vous. */
const POINT_UPCOMING = 2;
const COLOR = /^#[0-9a-f]{6}$/i;
export const MAX_TITLE = 80;
export const MAX_TIMERS = 8;
export const MAX_PARCELS = 10;
export const MAX_FLAGGED = 5;
const DELIVERED_KEEP_MS = 24 * 3600e3;
const WEEK_CAL_RE = /num[ée]ros de semaine/i;
const HHMM = /^\d{2}:\d{2}$/;

function isObj(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | null {
    return typeof v === 'string' && v.length > 0 ? v : null;
}
function num(v: unknown): number | null {
    const n =
        typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
    return Number.isFinite(n) ? n : null;
}
function clip(s: string, max: number): string {
    return s.length > max ? s.slice(0, max) : s;
}
/**
 * Exécute une section ; toute exception → null + échec. `emptyOk` dit si un
 * résultat null est légitime (source lue, rien à signaler) ; sinon un null
 * compte comme un échec de la source.
 */
function sectionOf(failed: SummarySection[]) {
    return <T>(
        key: SummarySection,
        fn: () => T | null,
        emptyOk = false,
    ): T | null => {
        try {
            const v = fn();
            if (v === null && !emptyOk) failed.push(key);
            return v;
        } catch {
            failed.push(key);
            return null;
        }
    };
}

// ── Météo ──────────────────────────────────────────────────────────────────

/** Même table que l'app (`lib/weatherIcon.ts`), en jetons neutres. */
export function weatherIcon(condition: string | undefined): WeatherIcon {
    const c = (condition ?? '').toLowerCase();
    if (c.includes('orage')) return 'storm';
    if (c.includes('neige')) return 'snow';
    if (c.includes('pluie') || c.includes('averse') || c.includes('bruine'))
        return 'rain';
    if (c.includes('brouillard') || c.includes('brume')) return 'fog';
    if (c.includes('couvert') || c.includes('nuageux') || c.includes('nuage'))
        return 'cloud';
    if (
        c.includes('dégagé') ||
        c.includes('clair') ||
        c.includes('ensoleillé') ||
        c.includes('soleil')
    )
        return 'sun';
    return 'cloud-sun';
}

function buildWeather(
    w: SummaryParts['weather'],
    today: string,
): WidgetSummary['weather'] {
    if (!w || !isObj(w.current)) return null;
    const temp = num(w.current.temperature_c);
    if (temp === null) return null;
    const text = String(w.current.condition ?? '');
    let min: number | null = null;
    let max: number | null = null;
    const forecast: WidgetForecastDay[] = [];
    if (isObj(w.forecast) && Array.isArray(w.forecast.forecast)) {
        const days = w.forecast.forecast.filter(isObj);
        const d = days.find((x) => x.date === today) ?? days[0];
        if (d) {
            min = num(d.temp_min_c);
            max = num(d.temp_max_c);
        }
        for (const x of days) {
            if (typeof x.date !== 'string' || x.date < today) continue;
            if (forecast.length >= MAX_FORECAST) break;
            const t = String(x.condition ?? '');
            const rain = num(x.precipitation_prob);
            forecast.push({
                date: x.date,
                min: num(x.temp_min_c),
                max: num(x.temp_max_c),
                icon: weatherIcon(t),
                text: t,
                rain: rain === null ? null : Math.round(rain),
            });
        }
    }
    return {
        temp: Math.round(temp),
        icon: weatherIcon(text),
        text,
        min,
        max,
        forecast,
    };
}

// ── Journées ───────────────────────────────────────────────────────────────

const MODE_LABELS: Record<DayPlan['mode'], string> = {
    onsite: 'Sur site',
    remote: 'Télétravail',
    off: 'Repos',
};

/** Libellé court du type de journée (mêmes mots que /emploi-du-temps). */
export function dayLabel(p: DayPlan): string {
    if (p.reason === 'conge') return 'Congé';
    if (p.reason === 'ferie') return p.label ? `Férié · ${p.label}` : 'Férié';
    return MODE_LABELS[p.mode] ?? 'Télétravail';
}

function toEvent(
    raw: unknown,
): (WidgetEvent & { calendar: string | null }) | null {
    if (!isObj(raw)) return null;
    const title = str(raw.title);
    if (!title) return null;
    const allDay = raw.allDay === true;
    const start =
        !allDay && typeof raw.start === 'string' && HHMM.test(raw.start)
            ? raw.start
            : null;
    const end =
        !allDay && typeof raw.end === 'string' && HHMM.test(raw.end)
            ? raw.end
            : null;
    const mode =
        raw.mode === 'visio' || raw.mode === 'onsite' ? raw.mode : 'unknown';
    return {
        title: clip(title, MAX_TITLE),
        start,
        end,
        allDay,
        mode,
        ruleId: str(raw.ruleId),
        calendar: str(raw.calendar),
    };
}

/** Fini à `nowHm` ? (horaire, fin connue — ou début si fin inconnue). */
function isOver(
    e: Pick<WidgetEvent, 'allDay' | 'start' | 'end'>,
    nowHm: string,
): boolean {
    if (e.allDay) return false;
    // Fin avant le début = passe minuit : jamais fini aujourd'hui.
    if (e.end && e.start && e.end < e.start) return false;
    const last = e.end ?? e.start;
    return last !== null && last <= nowHm;
}

function buildDays(
    plans: DayPlan[] | null,
    agenda: SummaryParts['agenda'],
    now: Date,
): WidgetSummary['days'] {
    if (!Array.isArray(plans) || plans.length === 0) return null;
    const today = localYmd(now);
    const hm = (n: number) => String(n).padStart(2, '0');
    const nowHm = `${hm(now.getHours())}:${hm(now.getMinutes())}`;
    const byDate = new Map<string, unknown[]>();
    if (Array.isArray(agenda)) {
        for (const d of agenda) {
            if (
                isObj(d) &&
                typeof d.date === 'string' &&
                Array.isArray(d.events)
            )
                byDate.set(d.date, d.events);
        }
    }
    return plans.map((p) => {
        const evs = (byDate.get(p.date) ?? [])
            .map(toEvent)
            .filter((e): e is NonNullable<ReturnType<typeof toEvent>> => !!e)
            .filter((e) => !(e.calendar && WEEK_CAL_RE.test(e.calendar)))
            .filter((e) => p.date !== today || !isOver(e, nowHm))
            .map(({ calendar: _c, ...e }) => e)
            .sort((a, b) =>
                (a.allDay ? '' : a.start ?? '~').localeCompare(
                    b.allDay ? '' : b.start ?? '~',
                ),
            );
        const onsite = p.mode === 'onsite';
        return {
            date: p.date,
            kind: p.mode,
            reason: p.reason,
            label: dayLabel(p),
            start: onsite ? p.leave ?? DEFAULT_LEAVE : null,
            end: onsite ? p.back ?? DEFAULT_BACK : null,
            events: evs.slice(0, MAX_EVENTS_PER_DAY),
            more: Math.max(0, evs.length - MAX_EVENTS_PER_DAY),
            agendaOk: byDate.has(p.date),
        };
    });
}

// ── Lecteur (même fusion que l'app, `mobile/app/lib/player.ts`) ────────────

function agendaByDate(agenda: SummaryParts['agenda']): Map<string, unknown[]> {
    const byDate = new Map<string, unknown[]>();
    if (!Array.isArray(agenda)) return byDate;
    for (const d of agenda) {
        if (isObj(d) && typeof d.date === 'string' && Array.isArray(d.events))
            byDate.set(d.date, d.events);
    }
    return byDate;
}

function nowHmOf(now: Date): string {
    const hm = (n: number) => String(n).padStart(2, '0');
    return `${hm(now.getHours())}:${hm(now.getMinutes())}`;
}

function agendaEvent(
    raw: unknown,
): (WidgetAgendaEvent & { calendar: string | null }) | null {
    const e = toEvent(raw);
    if (!e) return null;
    const color =
        isObj(raw) && typeof raw.color === 'string' && COLOR.test(raw.color)
            ? raw.color.toLowerCase()
            : null;
    return {
        title: e.title,
        start: e.start,
        end: e.end,
        allDay: e.allDay,
        mode: e.mode,
        color,
        calendar: e.calendar,
    };
}

const byStart = (
    a: { allDay: boolean; start: string | null },
    b: { allDay: boolean; start: string | null },
) =>
    (a.allDay ? '' : a.start ?? '~').localeCompare(
        b.allDay ? '' : b.start ?? '~',
    );

/** 7 jours à partir d'aujourd'hui ; les événements finis du jour sont retirés. */
export function buildAgendaSection(
    agenda: SummaryParts['agenda'],
    now: Date,
): WidgetSummary['agenda'] {
    if (!Array.isArray(agenda)) return null;
    const byDate = agendaByDate(agenda);
    const today = localYmd(now);
    const nowHm = nowHmOf(now);
    const days = Array.from({ length: AGENDA_DAYS }, (_, i) => {
        const date = addDays(today, i);
        const evs = (byDate.get(date) ?? [])
            .map(agendaEvent)
            .filter(
                (e): e is NonNullable<ReturnType<typeof agendaEvent>> => !!e,
            )
            .filter((e) => !(e.calendar && WEEK_CAL_RE.test(e.calendar)))
            .filter((e) => date !== today || !isOver(e, nowHm))
            .map(({ calendar: _c, ...e }) => e)
            .sort(byStart);
        return {
            date,
            events: evs.slice(0, MAX_AGENDA_EVENTS_PER_DAY),
            more: Math.max(0, evs.length - MAX_AGENDA_EVENTS_PER_DAY),
        };
    });
    return { ok: byDate.size > 0, days };
}

/**
 * Compteurs et premiers titres par jour, d'aujourd'hui à la fin de la fenêtre
 * lue, et fériés du mois courant et du suivant (calculés, donc aussi pour les
 * jours passés).
 */
export function buildMonthSection(
    agenda: SummaryParts['agenda'],
    now: Date,
): WidgetSummary['month'] {
    if (!Array.isArray(agenda)) return null;
    const today = localYmd(now);
    const counts: Record<string, number> = {};
    const events: Record<string, WidgetMonthEvent[]> = {};
    let to = today;
    for (const [date, raw] of agendaByDate(agenda)) {
        if (date < today) continue;
        if (date > to) to = date;
        const evs = raw
            .map(agendaEvent)
            .filter(
                (e): e is NonNullable<ReturnType<typeof agendaEvent>> =>
                    !!e && !(e.calendar && WEEK_CAL_RE.test(e.calendar)),
            )
            .sort(byStart);
        if (evs.length === 0) continue;
        counts[date] = evs.length;
        events[date] = evs
            .slice(0, MAX_MONTH_EVENTS_PER_DAY)
            .map((e) => ({ title: e.title, color: e.color, allDay: e.allDay }));
    }
    const y = now.getFullYear();
    const m = now.getMonth();
    const first = localYmd(new Date(y, m, 1));
    const last = localYmd(new Date(y, m + 2, 0));
    const holidays: Record<string, string> = {};
    for (const year of [y, y + 1]) {
        for (const [date, name] of frenchHolidays(year)) {
            if (date >= first && date <= last) holidays[date] = name;
        }
    }
    return { from: today, to, ok: true, counts, events, holidays };
}

/** Post-its (ordre Yoji) et tâches en cours, bornés. */
export function buildTodos(
    todos: SummaryParts['todos'],
): WidgetSummary['todos'] {
    if (!todos) return null;
    const postitsRaw = Array.isArray(todos.postits) ? todos.postits : null;
    const doingList =
        isObj(todos.doing) && Array.isArray(todos.doing.tasks)
            ? (todos.doing.tasks as unknown[])
            : Array.isArray(todos.doing)
            ? (todos.doing as unknown[])
            : null;
    if (!postitsRaw && !doingList) return null;
    const postits = (postitsRaw ?? [])
        .filter(isObj)
        .filter((p) => str(p.id) && str(p.title))
        .map((p) => ({
            id: String(p.id),
            title: clip(String(p.title), MAX_TITLE),
            ageDays: Math.max(0, Math.floor(num(p.ageDays) ?? 0)),
        }));
    const doingTotal = isObj(todos.doing) ? num(todos.doing.total) : null;
    const doing = (doingList ?? [])
        .filter(isObj)
        .filter((t) => str(t.id) && str(t.title))
        .map((t) => ({
            id: String(t.id),
            title: clip(String(t.title), MAX_TITLE),
            project: str(t.project),
        }));
    return {
        postits: postits.slice(0, MAX_POSTITS),
        postitsMore: Math.max(0, postits.length - MAX_POSTITS),
        doing: doing.slice(0, MAX_DOING),
        doingMore: Math.max(
            0,
            Math.max(doingTotal ?? 0, doing.length) - MAX_DOING,
        ),
    };
}

function buildTasks(
    cards: SummaryParts['tasks'],
    today: string,
): WidgetSummary['tasks'] {
    if (!cards) return null;
    const list = sortTasks(cards.filter(isTask), today);
    return {
        items: list.slice(0, MAX_TASKS).map((c) => ({
            id: c.id,
            title: clipWords(c.title, MAX_TITLE),
            dueDate: c.dueDate,
            dueTime: c.dueTime,
            urgent: isUrgent(c),
        })),
        more: Math.max(0, list.length - MAX_TASKS),
    };
}

function buildPoint(v: SummaryParts['point']): WidgetSummary['point'] {
    if (!v) throw new Error('point');
    if (v.at === null) return null;
    const kept = MAX_POINT_ITEMS - Math.min(POINT_UPCOMING, v.upcoming.length);
    const rows = [...v.todo.slice(0, kept), ...v.upcoming].slice(
        0,
        MAX_POINT_ITEMS,
    );
    return {
        at: new Date(v.at).toISOString(),
        headline: v.headline ?? '',
        items: rows.map((r) => ({
            id: r.id,
            kind: r.kind,
            title: clipWords(r.title, MAX_TITLE),
            date: r.date,
            time: r.time,
            urgent: r.urgent,
        })),
        more:
            v.todo.length +
            v.upcoming.length -
            rows.length +
            v.more.todo +
            v.more.upcoming,
        suggestions: v.suggestions.length,
        failed: v.failed,
    };
}

const SOURCE_LABELS: Record<string, string> = {
    spotify: 'Spotify',
    airplay: 'AirPlay',
    bluetooth: 'Bluetooth',
    dlna: 'DLNA',
    tidal: 'Tidal',
    qobuz: 'Qobuz',
    aux: 'Entrée ligne',
    optical: 'Optique',
    hdmi: 'HDMI',
    usb: 'USB',
    réseau: 'Radio',
    multiroom: 'Multiroom',
};

/**
 * `spotify` = `get_playback_state` brut ({playing, track, artist, album,
 * device:{volume}}), `wiim` = `wiim_status` brut. null si aucune des deux
 * n'est lisible.
 */
export function mergePlayer(
    spotify: unknown,
    wiim: unknown,
): WidgetPlayer | null {
    const w = isObj(wiim) && typeof wiim.controller === 'string' ? wiim : null;
    const s = isObj(spotify) ? spotify : null;
    if (!w && !s) return null;
    if (w?.controller === 'wiim') {
        return {
            controller: 'wiim',
            playing: w.playing === true,
            title: str(w.title),
            artist: str(w.artist),
            album: str(w.album),
            art: str(w.art),
            source:
                (str(w.source) && SOURCE_LABELS[w.source as string]) || 'Cast',
            volume: num(w.volume),
        };
    }
    const sPlaying = s?.playing === true || s?.isPlaying === true;
    const sTrack = str(s?.track) ?? str(s?.trackName);
    const sVolume = isObj(s?.device)
        ? num((s!.device as any).volume)
        : num(s?.volume);
    if (w?.controller === 'spotify' || sPlaying || (!w && sTrack)) {
        const onWiim = w?.controller === 'spotify';
        return {
            controller: 'spotify',
            playing: s ? sPlaying : w?.playing === true,
            title: sTrack ?? str(w?.title),
            artist: str(s?.artist) ?? str(s?.artistName) ?? str(w?.artist),
            album: str(s?.album) ?? str(s?.albumName) ?? str(w?.album),
            art: onWiim ? str(w?.art) : null,
            source: 'Spotify',
            volume: sVolume ?? num(w?.volume),
        };
    }
    return {
        controller: 'idle',
        playing: false,
        title: null,
        artist: null,
        album: null,
        art: null,
        source: 'Spotify',
        volume: num(w?.volume) ?? sVolume,
    };
}

// ── Colis ──────────────────────────────────────────────────────────────────

const PARCEL_RANK: Record<string, number> = {
    pickup_ready: 0,
    out_for_delivery: 1,
    problem: 2,
    in_transit: 3,
    shipped: 4,
    announced: 5,
    delivered: 6,
};

function buildParcels(raw: unknown, nowMs: number): WidgetSummary['parcels'] {
    if (!Array.isArray(raw)) return null;
    return raw
        .filter(isObj)
        .filter((p) => typeof p.id === 'string' && typeof p.status === 'string')
        .map((p) => ({
            id: p.id as string,
            label: clip(
                str(p.content) ?? str(p.label) ?? str(p.tracking) ?? 'Colis',
                MAX_TITLE,
            ),
            status: p.status as string,
            updatedAt: num(p.updatedAt) ?? 0,
            eta: str(p.estimatedDate),
        }))
        .filter(
            (p) =>
                p.status !== 'delivered' ||
                nowMs - p.updatedAt < DELIVERED_KEEP_MS,
        )
        .sort(
            (a, b) =>
                (PARCEL_RANK[a.status] ?? 9) - (PARCEL_RANK[b.status] ?? 9) ||
                b.updatedAt - a.updatedAt,
        )
        .slice(0, MAX_PARCELS)
        .map(({ updatedAt, ...p }) => ({
            ...p,
            at: new Date(updatedAt).toISOString(),
        }));
}

// ── Assemblage ─────────────────────────────────────────────────────────────

export function buildWidgetSummary(
    parts: SummaryParts,
    now: Date,
): WidgetSummary {
    const nowMs = now.getTime();
    const failed: SummarySection[] = [];
    const section = sectionOf(failed);
    const summary: WidgetSummary = {
        generatedAt: now.toISOString(),
        failed,
        presence: section('presence', () =>
            parts.presence === 'home' ||
            parts.presence === 'away' ||
            parts.presence === 'unknown'
                ? { state: parts.presence }
                : null,
        ),
        door: section(
            'door',
            () => {
                if (!Array.isArray(parts.doors)) throw new Error('doors');
                const d = parts.doors.find(isObj);
                // Liste lue mais vide : aucune porte, rien à signaler.
                if (!d) return null;
                const id = num(d.id) ?? num(d.nukiId);
                if (id === null) throw new Error('door id');
                const state =
                    (isObj(d.state) ? str(d.state.stateName) : null) ??
                    str(d.stateName) ??
                    'unknown';
                return { id, name: str(d.name), state };
            },
            true,
        ),
        lights: section('lights', () => {
            if (!Array.isArray(parts.lights)) return null;
            let on = 0;
            const rooms: string[] = [];
            const list = parts.lights.filter(isObj);
            for (const l of list) {
                const lit =
                    l.on === true || (isObj(l.state) && l.state.on === true);
                if (!lit) continue;
                on++;
                const room = str(l.room);
                if (room && !rooms.includes(room)) rooms.push(room);
            }
            return { on, total: list.length, rooms };
        }),
        weather: section('weather', () =>
            buildWeather(parts.weather, localYmd(now)),
        ),
        days: section(
            'days',
            () => {
                if (!Array.isArray(parts.plans)) throw new Error('plans');
                return buildDays(parts.plans, parts.agenda, now);
            },
            true,
        ),
        wakeup: section(
            'wakeup',
            () => {
                if (!Array.isArray(parts.wakeups)) throw new Error('wakeups');
                const next = parts.wakeups
                    .filter((o) => num(o.at) !== null && o.at > nowMs)
                    .sort((a, b) => a.at - b.at)[0];
                return next
                    ? {
                          at: new Date(next.at).toISOString(),
                          name: next.name,
                          source: next.source,
                          room: next.room ?? null,
                          rampMin: next.room ? num(next.rampMin) : null,
                          brief: next.brief === true,
                      }
                    : null;
            },
            true,
        ),
        timers: section('timers', () => {
            if (!Array.isArray(parts.timers)) return null;
            return parts.timers
                .filter(isObj)
                .map((t) => ({
                    id: String(t.id ?? ''),
                    label: clip(str(t.label) ?? 'Minuteur', MAX_TITLE),
                    firesAt: num(t.fires_at) ?? num(t.firesAt) ?? 0,
                    room: str(t.room),
                }))
                .filter((t) => t.id && t.firesAt > nowMs)
                .sort((a, b) => a.firesAt - b.firesAt)
                .slice(0, MAX_TIMERS);
        }),
        parcels: section('parcels', () => buildParcels(parts.parcels, nowMs)),
        player: section('player', () =>
            parts.player
                ? mergePlayer(parts.player.spotify, parts.player.wiim)
                : null,
        ),
        mail: section('mail', () => {
            const m = parts.mail;
            if (!m) return null;
            const t = m.triage;
            const held = num(m.held);
            if (!t && held === null) return null;
            const actions = (
                Array.isArray(t?.actions) ? t!.actions : []
            ).filter(isObj);
            return {
                flagged: actions.slice(0, MAX_FLAGGED).map((a) => ({
                    from: clip(String(a.from ?? ''), MAX_TITLE),
                    subject: clip(String(a.subject ?? ''), MAX_TITLE),
                })),
                more: Math.max(0, actions.length - MAX_FLAGGED),
                newSenders: num(t?.pendingCount) ?? 0,
                held: held ?? 0,
            };
        }),
        agenda: section('agenda', () => buildAgendaSection(parts.agenda, now)),
        month: section('month', () => buildMonthSection(parts.agenda, now)),
        todos: section('todos', () => buildTodos(parts.todos ?? null)),
        tasks: section('tasks', () => buildTasks(parts.tasks, localYmd(now))),
        point: section('point', () => buildPoint(parts.point), true),
    };
    return summary;
}
