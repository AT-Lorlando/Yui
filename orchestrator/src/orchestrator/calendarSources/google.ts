// Occurrences d'une source Google, depuis la sortie de `list_calendar_events`
// (mcp-calendar, même forme que `formatEvent`). Charge malformée → lève : la
// source est alors gelée sur son dernier bon instantané, jamais vidée.

import { GoogleCalendarInfo, looksUnifiedCalendar } from './model';
import type { SourceOccurrence } from './occurrence';

function isObj(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
    return typeof v === 'string' ? v : '';
}

function strOrNull(v: unknown): string | null {
    return typeof v === 'string' && v ? v : null;
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;

export function googleOccurrences(
    raw: unknown,
    sourceId: string,
): SourceOccurrence[] {
    if (!isObj(raw) || !Array.isArray(raw.events))
        throw new Error('Réponse Google illisible');
    const out: SourceOccurrence[] = [];
    for (const ev of raw.events as unknown[]) {
        if (!isObj(ev)) continue;
        if (ev.cancelled === true || ev.status === 'cancelled') continue;
        const id = str(ev.id);
        const date = str(ev.date);
        if (!id || !YMD.test(date)) continue;
        const allDay = ev.all_day === true;
        out.push({
            key: `g:${sourceId}:${id}`,
            sourceId,
            eventId: id,
            title: str(ev.title) || '(Sans titre)',
            date,
            endDate: allDay ? strOrNull(ev.end_date) : null,
            start: !allDay && typeof ev.start === 'string' ? ev.start : null,
            durationMin:
                !allDay && typeof ev.duration_min === 'number'
                    ? ev.duration_min
                    : null,
            allDay,
            location: strOrNull(ev.location),
            description: strOrNull(ev.description) ?? strOrNull(ev.note),
            attendees: Array.isArray(ev.attendees)
                ? (ev.attendees as unknown[])
                      .map((a) => (isObj(a) ? str(a.name) : str(a)))
                      .filter(Boolean)
                : [],
            meetLink: strOrNull(ev.meet_link),
            ruleId: strOrNull(ev.yui_rule),
            yuiInstance: strOrNull(ev.yui_instance),
            yuiUnified: !!strOrNull(ev.yui_unified),
        });
    }
    return out;
}

/**
 * Sortie de `list_calendars`. `unified` : agenda « Unifié » d'une instance de
 * Yui (celle-ci ou l'autre — dev et prod partagent le compte Google).
 */
export function parseGoogleCalendars(res: unknown): GoogleCalendarInfo[] {
    const list = (res as { calendars?: unknown } | null)?.calendars;
    if (!Array.isArray(list)) throw new Error('liste des agendas illisible');
    const out: GoogleCalendarInfo[] = [];
    for (const c of list as Array<Record<string, unknown>>) {
        if (!c || typeof c.id !== 'string' || !c.id) continue;
        const info: GoogleCalendarInfo = {
            id: c.id,
            name: typeof c.name === 'string' && c.name ? c.name : c.id,
            primary: c.primary === true,
            accessRole:
                typeof c.access_role === 'string'
                    ? c.access_role
                    : typeof c.accessRole === 'string'
                    ? c.accessRole
                    : '',
            color: typeof c.color === 'string' ? c.color : null,
        };
        if (c.primary !== true && looksUnifiedCalendar(c.name, c.description))
            info.unified = true;
        out.push(info);
    }
    return out;
}
