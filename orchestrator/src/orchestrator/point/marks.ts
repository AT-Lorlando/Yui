// Ce que Jérémy a effacé ou traité. Une marque tombe quand l'élément change.

import { addDays, localYmd } from '../schedule/dayPlan';
import type { PointItem } from './model';

export interface Mark {
    fp: string;
    at: number;
    /** Présent = traité (mail ou retenu coché), gardé pour « Fait ». */
    handled?: PointItem;
}
/** Par identité d'élément (`PointItem.ids`). */
export type Marks = Record<string, Mark>;

const KEEP_DAYS = 14;

/** Jours où un élément effacé avant revient de lui-même. */
function returnDays(i: PointItem, markedOn: string): string[] {
    if (i.kind === 'task') return [addDays(markedOn, 1)];
    if (i.kind === 'event') return [addDays(i.date!, -1), i.date!];
    return [];
}

export function isMuted(i: PointItem, marks: Marks, now: Date): boolean {
    const mark = i.ids.map((id) => marks[id]).find((m) => m?.fp === i.fp);
    if (!mark) return false;
    if (mark.handled) return true;
    const markedOn = localYmd(new Date(mark.at));
    const today = localYmd(now);
    return !returnDays(i, markedOn).some((d) => markedOn < d && d <= today);
}

function put(marks: Marks, i: PointItem, mark: Mark): Marks {
    return { ...marks, ...Object.fromEntries(i.ids.map((id) => [id, mark])) };
}

/** « Effacer » ; un élément déjà traité le reste. */
export const clearItems = (
    marks: Marks,
    items: PointItem[],
    now: Date,
): Marks =>
    items
        .filter((i) => !i.ids.some((id) => marks[id]?.handled))
        .reduce((m, i) => put(m, i, { fp: i.fp, at: now.getTime() }), marks);

export const handleItem = (marks: Marks, i: PointItem, now: Date): Marks =>
    put(marks, i, { fp: i.fp, at: now.getTime(), handled: i });

export const unhandle = (marks: Marks, i: PointItem): Marks =>
    Object.fromEntries(
        Object.entries(marks).filter(([id]) => !i.ids.includes(id)),
    );

/** Traités depuis `since`, une fois chacun, le plus récent d'abord. */
export function handledSince(
    marks: Marks,
    since: number,
): Array<{ item: PointItem; at: number }> {
    const out = new Map<string, { item: PointItem; at: number }>();
    for (const m of Object.values(marks))
        if (m.handled && m.at >= since)
            out.set(m.handled.id, { item: m.handled, at: m.at });
    return [...out.values()].sort((a, b) => b.at - a.at);
}

/** Oublie les vieilles marques, sauf celles de ce que les sources rendent encore. */
export function purgeMarks(marks: Marks, read: PointItem[], now: Date): Marks {
    const alive = new Set(read.flatMap((i) => i.ids));
    return Object.fromEntries(
        Object.entries(marks).filter(
            ([id, m]) =>
                now.getTime() - m.at < KEEP_DAYS * 86_400_000 || alive.has(id),
        ),
    );
}
