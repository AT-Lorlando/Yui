// Fabriques partagées par les tests du module (pas de logique métier).

import type { CalendarSource } from './model';
import type { SourceOccurrence } from './occurrence';

export function occ(
    p: Partial<SourceOccurrence> & { sourceId: string; title: string },
): SourceOccurrence {
    const date = p.date ?? '2026-12-01';
    const allDay = p.allDay ?? false;
    const start = allDay ? null : p.start === undefined ? '14:00' : p.start;
    return {
        key:
            p.key ??
            `ics:${p.sourceId}:${p.title.replace(/\W+/g, '')}:${date}${
                start ? 'T' + start.replace(':', '') : ''
            }`,
        sourceId: p.sourceId,
        eventId: p.eventId ?? null,
        title: p.title,
        date,
        endDate: p.endDate ?? null,
        start,
        durationMin: allDay
            ? null
            : p.durationMin === undefined
            ? 60
            : p.durationMin,
        allDay,
        location: p.location ?? null,
        description: p.description ?? null,
        attendees: p.attendees ?? [],
        meetLink: p.meetLink ?? null,
        ruleId: p.ruleId ?? null,
        yuiInstance: p.yuiInstance ?? null,
        yuiUnified: p.yuiUnified ?? false,
    };
}

export function src(
    id: string,
    p: Partial<CalendarSource> = {},
): CalendarSource {
    return {
        id,
        name: p.name ?? id,
        color: p.color ?? '#8b5cf6',
        role: p.role ?? 'perso',
        kind: p.kind ?? 'ics',
        ...(p.kind === 'google'
            ? { calendarId: p.calendarId ?? `${id}@group` }
            : { url: p.url ?? `https://ics.example/${id}/secret.ics` }),
        enabled: p.enabled ?? true,
        copyToUnified: p.copyToUnified ?? true,
    };
}
