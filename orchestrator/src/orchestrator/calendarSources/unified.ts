// « Unifié » (pur) : événements voulus depuis la vue unifiée, et plan
// create/update/remove contre les événements déjà étiquetés `yuiUnified`.
// Jamais le passé (événement entièrement passé, minuté du jour commencé — une
// journée entière qui couvre encore aujourd'hui reste modifiable), jamais
// au-delà de l'horizon, jamais un événement d'une autre instance (dev et prod
// partagent le compte Google).

import { addDays, localYmd } from '../schedule/dayPlan';
import type { UnifiedEvent } from './merge';
import type { CalendarSource } from './model';

/** Forme renvoyée par `list_tagged_events {tag:'yuiUnified'}` (mcp-calendar). */
export interface UnifiedTaggedEvent {
    id: string;
    calendarId: string;
    title: string;
    date: string;
    endDate: string | null;
    allDay: boolean;
    start: string | null;
    durationMin: number | null;
    location: string | null;
    description: string | null;
    yuiUnified: string;
    yuiInstance: string | null;
    /**
     * Sources membres (propriété privée `yuiSources`) ; null pour un événement
     * posé avant qu'on l'écrive — ses sources sont alors inconnues.
     */
    yuiSources?: string[] | null;
}

export interface UnifiedDesired {
    key: string;
    title: string;
    date: string;
    endDate: string | null;
    allDay: boolean;
    start: string | null;
    durationMin: number | null;
    location: string | null;
    description: string;
    /** Sources membres (écrites dans `yuiSources`). */
    sourceIds: string[];
}

export interface UnifiedPlan {
    create: UnifiedDesired[];
    update: Array<{ event: UnifiedTaggedEvent; want: UnifiedDesired }>;
    remove: UnifiedTaggedEvent[];
}

export const UNIFIED_HORIZON_DAYS = 92;

/** Titre que Google relit pour un résumé vide. */
const UNTITLED = '(Sans titre)';

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Événements à recopier : ceux dont au moins une source a `copyToUnified`.
 * Normalisés comme Google les relira (sinon une mise à jour à chaque run).
 */
export function desiredFor(
    events: UnifiedEvent[],
    sources: CalendarSource[],
): UnifiedDesired[] {
    const byId = new Map(sources.map((s) => [s.id, s]));
    const out: UnifiedDesired[] = [];
    for (const u of events) {
        if (!u.sourceIds.some((id) => byId.get(id)?.copyToUnified)) continue;
        const names = u.sourceIds.map((id) => byId.get(id)?.name ?? id);
        const line = `Sources : ${names.join(', ')}`;
        const desc = u.description?.trim();
        out.push({
            key: u.key,
            title: u.title?.trim() || UNTITLED,
            date: u.date,
            endDate:
                u.allDay && u.endDate && u.endDate > u.date ? u.endDate : null,
            allDay: u.allDay,
            start: u.allDay ? null : u.start,
            durationMin: u.allDay ? null : u.durationMin ?? 0,
            location: u.location?.trim() || null,
            description: desc ? `${desc}\n\n${line}` : line,
            sourceIds: [...u.sourceIds],
        });
    }
    return out;
}

const blank = (s: string | null | undefined) => s ?? '';

function sameEvent(e: UnifiedTaggedEvent, w: UnifiedDesired): boolean {
    return (
        e.title === w.title &&
        e.date === w.date &&
        (e.endDate ?? null) === (w.endDate ?? null) &&
        e.allDay === w.allDay &&
        (w.allDay ||
            (e.start === w.start &&
                (e.durationMin ?? 0) === (w.durationMin ?? 0))) &&
        blank(e.location) === blank(w.location) &&
        blank(e.description) === blank(w.description) &&
        // Un ancien événement sans `yuiSources` est réécrit une fois pour l'avoir.
        sourcesTag(e.yuiSources) === sourcesTag(w.sourceIds)
    );
}

/** Valeur de la propriété privée `yuiSources` (ids triés, séparés par des virgules). */
export function sourcesTag(ids: string[] | null | undefined): string | null {
    return ids ? [...ids].sort().join(',') : null;
}

export function planUnified(
    desired: UnifiedDesired[],
    existing: UnifiedTaggedEvent[],
    now: Date,
    /**
     * `frozen` : sources en échec ou jamais lues. Un événement dont une source
     * membre est gelée n'est jamais retiré (ses occurrences manquent peut-être
     * seulement) ; un événement aux sources inconnues est gelé dès qu'UNE
     * source l'est. Les autres retraits se font normalement.
     */
    opts: { instance: string; frozen: string[] },
    horizonDays: number = UNIFIED_HORIZON_DAYS,
): UnifiedPlan {
    const today = localYmd(now);
    const nowHm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const end = addDays(today, horizonDays);
    const frozen = new Set(opts.frozen);

    // Intouchable : entièrement passé, ou minuté du jour déjà commencé. Une
    // journée entière qui couvre encore aujourd'hui (congé commencé, raccourci
    // ou annulé) reste modifiable — Google l'accepte.
    const locked = (e: {
        date: string;
        endDate: string | null;
        allDay: boolean;
        start: string | null;
    }) =>
        e.allDay
            ? (e.endDate && e.endDate > e.date ? e.endDate : e.date) < today
            : e.date < today ||
              (e.date === today && (e.start === null || e.start <= nowHm));

    // Voulu trop tard pour être posé : minuté d'un jour passé ou du jour déjà
    // commencé, journée entière entièrement passée. Une journée entière qui
    // couvre encore aujourd'hui reste posable (sinon un congé commencé dont la
    // clé change — fusion, nouvelle source — disparaîtrait de « Unifié »).
    const tooLate = (w: UnifiedDesired) =>
        w.allDay
            ? locked(w)
            : w.date < today || (w.date === today && blank(w.start) <= nowHm);

    // Mise à jour d'un exemplaire ouvert : une journée entière se corrige même
    // vers une fin passée (congé raccourci à hier) ; un minuté jamais vers un
    // horaire déjà commencé.
    const tooLateToUpdate = (w: UnifiedDesired) => !w.allDay && tooLate(w);

    const removable = (e: UnifiedTaggedEvent) =>
        e.yuiSources
            ? !e.yuiSources.some((id) => frozen.has(id))
            : frozen.size === 0;

    const want = new Map<string, UnifiedDesired>();
    for (const w of desired) if (!want.has(w.key)) want.set(w.key, w);

    const byKey = new Map<string, UnifiedTaggedEvent[]>();
    for (const e of existing) {
        if (e.yuiInstance !== opts.instance) continue;
        if (e.date > end) continue;
        const list = byKey.get(e.yuiUnified);
        if (list) list.push(e);
        else byKey.set(e.yuiUnified, [e]);
    }

    const plan: UnifiedPlan = { create: [], update: [], remove: [] };
    for (const [key, events] of byKey) {
        const w = want.get(key);
        const open = events.filter((e) => !locked(e));
        if (!w) {
            plan.remove.push(...open.filter(removable));
            continue;
        }
        // Un exemplaire verrouillé couvre déjà l'événement : doublons ouverts retirés.
        if (open.length < events.length) {
            plan.remove.push(...open);
            continue;
        }
        const keep = open.find((e) => sameEvent(e, w)) ?? open[0];
        plan.remove.push(...open.filter((e) => e !== keep));
        if (!sameEvent(keep, w) && !tooLateToUpdate(w))
            plan.update.push({ event: keep, want: w });
    }

    for (const [key, w] of want) {
        if (byKey.has(key)) continue;
        if (tooLate(w) || w.date > end) continue;
        plan.create.push(w);
    }
    return plan;
}
