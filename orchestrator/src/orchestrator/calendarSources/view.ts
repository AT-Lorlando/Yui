// Vue unifiée (pure) : sources actives → exclusions → renommage → fusion →
// fenêtre. Et sa traduction en AgendaEvent pour les lecteurs internes.

import type { AgendaEvent } from '../agendaSecretary';
import { addDays } from '../schedule/dayPlan';
import { mergeOccurrences, UnifiedEvent } from './merge';
import type { CalendarSource, SourceRole, SourcesConfig } from './model';
import { sameGoogleCalendar } from './model';
import type { SourceOccurrence } from './occurrence';
import { applyRenames } from './rename';

/** Une source qui est l'agenda « Unifié » lui-même : jamais lue (boucle). */
export function isUnifiedSource(
    s: CalendarSource,
    unifiedId: string | null,
): boolean {
    return (
        s.kind === 'google' &&
        !!unifiedId &&
        !!s.calendarId &&
        sameGoogleCalendar(s.calendarId, unifiedId, null)
    );
}

/** Dernier jour (YYYY-MM-DD) couvert par un événement. */
export function lastDayOf(e: {
    date: string;
    endDate: string | null;
    start: string | null;
    durationMin: number | null;
    allDay: boolean;
}): string {
    if (e.allDay) return e.endDate && e.endDate > e.date ? e.endDate : e.date;
    if (!e.start || !e.durationMin || e.durationMin <= 0) return e.date;
    const [h, m] = e.start.split(':').map(Number);
    const extra = Math.floor((h * 60 + m + e.durationMin - 1) / 1440);
    return extra > 0 ? addDays(e.date, extra) : e.date;
}

export function buildView(
    cfg: SourcesConfig,
    snaps: Record<string, SourceOccurrence[]>,
    myInstance: string | null,
    from: string,
    to: string,
): UnifiedEvent[] {
    const active = cfg.sources.filter(
        (s) => s.enabled && !isUnifiedSource(s, cfg.unified.calendarId),
    );
    const occs: SourceOccurrence[] = [];
    for (const s of active) {
        for (const o of snaps[s.id] ?? []) {
            if (o.sourceId !== s.id) continue;
            if (o.yuiUnified) continue;
            // Événement posé par l'autre instance (dev/prod, même compte).
            if (o.yuiInstance && o.yuiInstance !== myInstance) continue;
            if (o.date > to || lastDayOf(o) < from) continue;
            occs.push(o);
        }
    }
    return mergeOccurrences(
        applyRenames(occs, cfg.renames),
        active,
        cfg.unmerge,
    ).filter((u) => u.date <= to && lastDayOf(u) >= from);
}

export type UnifiedAgendaEvent = AgendaEvent & {
    sources: string[];
    role: SourceRole;
};

export function unifiedToAgendaEvent(
    u: UnifiedEvent,
    sources: CalendarSource[],
): UnifiedAgendaEvent {
    const byId = new Map(sources.map((s) => [s.id, s]));
    const win = byId.get(u.winner.sourceId);
    const id =
        win?.kind === 'google' && u.winner.eventId
            ? u.winner.eventId
            : u.winner.key;
    return {
        id,
        title: u.title,
        date: u.date,
        endDate: u.endDate,
        start: u.start,
        allDay: u.allDay,
        location: u.location,
        description: u.description,
        durationMin: u.durationMin,
        attendees: [...u.attendees],
        calendar: win?.name ?? u.winner.sourceId,
        meetLink: u.meetLink,
        calendarId: u.winner.sourceId,
        ruleId: u.ruleId,
        sources: u.sourceIds.map((sid) => byId.get(sid)?.name ?? sid),
        role: u.role,
        memberKeys: u.members.map((m) => m.key),
    };
}
