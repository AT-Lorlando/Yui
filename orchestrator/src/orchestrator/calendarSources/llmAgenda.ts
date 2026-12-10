// Outils agenda du LLM (get_today / get_week / get_schedule) servis depuis la
// vue unifiée : sources ICS (Outlook…), renommages, noms affichés, fusion et
// trajets en train regroupés. Sans vue prête, ou pour un filtre par agenda
// Google, on laisse mcp-calendar répondre (null).

import { addDays, localYmd } from '../schedule/dayPlan';
import { weekdayOf } from '../schedule/holidays';

export const LLM_AGENDA_TOOLS = new Set([
    'get_today',
    'get_week',
    'get_schedule',
]);

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 62;

/** Plage demandée (inclusive), ou null si l'appel doit aller à mcp-calendar. */
export function llmAgendaRange(
    name: string,
    args: Record<string, unknown>,
    today: string,
): { from: string; to: string } | null {
    if (name === 'get_today') return { from: today, to: today };
    if (name === 'get_week') {
        const wd = weekdayOf(today); // 0 = dimanche
        const from = addDays(today, wd === 0 ? -6 : 1 - wd);
        return { from, to: addDays(from, 6) };
    }
    if (name !== 'get_schedule') return null;
    if (Array.isArray(args.calendarIds) && args.calendarIds.length > 0)
        return null;
    const from =
        typeof args.startDate === 'string' && args.startDate
            ? args.startDate
            : today;
    const to =
        typeof args.endDate === 'string' && args.endDate ? args.endDate : from;
    if (!YMD.test(from) || !YMD.test(to) || to < from) return null;
    if (spanDays(from, to) > MAX_DAYS) return null;
    return { from, to };
}

export function spanDays(from: string, to: string): number {
    return (
        Math.round(
            (Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) /
                86_400_000,
        ) + 1
    );
}

/** Champs utiles d'un élément d'agenda (forme de `GET /calendar/agenda`). */
export interface LlmAgendaItem {
    title: string;
    date: string;
    endDate: string | null;
    start: string | null;
    end: string | null;
    durationMin: number | null;
    allDay: boolean;
    location: string | null;
    meetLink: string | null;
    mode: string;
    sources: string[];
    role: string | null;
    originalTitle?: string | null;
    note?: string | null;
}

/** Réponse compacte, mêmes noms de champs que mcp-calendar (snake_case). */
export function formatLlmAgenda(
    from: string,
    to: string,
    days: Array<{ date: string; events: LlmAgendaItem[] }>,
    calendarOk: boolean,
): object {
    const out = days
        .filter((d) => d.events.length > 0)
        .map((d) => ({
            date: d.date,
            events: d.events.map((e) => {
                const ev: Record<string, unknown> = { title: e.title };
                if (e.allDay) {
                    ev.all_day = true;
                    if (e.endDate && e.endDate !== e.date)
                        ev.end_date = e.endDate;
                } else {
                    ev.start = e.start;
                    if (e.end) ev.end = e.end;
                    if (e.durationMin !== null) ev.duration_min = e.durationMin;
                }
                if (e.location) ev.location = e.location;
                if (e.meetLink) ev.meet_link = e.meetLink;
                if (e.mode !== 'unknown') ev.mode = e.mode;
                if (e.sources.length) ev.calendar = e.sources.join(', ');
                if (e.role) ev.role = e.role;
                if (e.originalTitle) ev.original_title = e.originalTitle;
                if (e.note) ev.note = e.note;
                return ev;
            }),
        }));
    const res: Record<string, unknown> = { start: from, end: to, days: out };
    if (!calendarOk)
        res.warning =
            "Une source d'agenda n'a pas pu être relue : la liste peut être incomplète.";
    return res;
}

type AgendaReader = (
    from: string,
    days: number,
) => Promise<{
    days: Array<{ date: string; events: LlmAgendaItem[] }>;
    calendarOk: boolean;
}>;

let reader: AgendaReader | null = null;
let isReady: () => boolean = () => false;

/** Posé par main.ts (buildAgenda + état de la vue) : évite un import circulaire. */
export function setLlmAgendaReader(
    r: AgendaReader | null,
    ready: () => boolean,
): void {
    reader = r;
    isReady = ready;
}

/** Réponse d'un outil agenda du LLM depuis la vue unifiée, ou null (→ MCP). */
export async function llmAgendaCall(
    name: string,
    args: Record<string, unknown>,
    now: Date = new Date(),
): Promise<object | null> {
    if (!LLM_AGENDA_TOOLS.has(name) || !reader || !isReady()) return null;
    const range = llmAgendaRange(name, args, localYmd(now));
    if (!range) return null;
    const res = await reader(range.from, spanDays(range.from, range.to));
    return formatLlmAgenda(range.from, range.to, res.days, res.calendarOk);
}
