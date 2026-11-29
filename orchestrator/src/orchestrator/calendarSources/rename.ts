// Renommage par règle (pur) : appliqué à chaque occurrence AVANT la fusion.
// Comparaisons sans accents ni casse ; la première règle (ordre de la liste)
// qui s'applique gagne. Une règle *nomme*, elle ne devine pas.

import { weekdayOf } from '../schedule/holidays';
import type { RenameRule } from './model';
import type { SourceOccurrence } from './occurrence';

/** NFD sans diacritiques, minuscules, sans espaces de bord. */
export function fold(s: string): string {
    return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
}

export function renameMatches(rule: RenameRule, o: SourceOccurrence): boolean {
    if (rule.sourceId !== o.sourceId) return false;
    const t = fold(o.title ?? '');
    const { equals, contains } = rule.match.title;
    if (equals !== undefined) {
        if (t !== fold(equals)) return false;
    } else if (contains !== undefined) {
        const c = fold(contains);
        if (!c || !t.includes(c)) return false;
    } else return false;
    if (
        rule.match.weekday !== undefined &&
        weekdayOf(o.date) !== rule.match.weekday
    )
        return false;
    if (rule.match.start !== undefined) {
        if (o.allDay || o.start !== rule.match.start) return false;
    }
    if (rule.match.location !== undefined) {
        const l = fold(rule.match.location);
        if (!o.location || !fold(o.location).includes(l)) return false;
    }
    return true;
}

/** Nouvelles occurrences (titre remplacé par la première règle qui s'applique). */
export function applyRenames(
    occs: SourceOccurrence[],
    renames: RenameRule[],
): SourceOccurrence[] {
    if (renames.length === 0) return occs.map((o) => ({ ...o }));
    return occs.map((o) => {
        const r = renames.find((x) => renameMatches(x, o));
        return r ? { ...o, title: r.title } : { ...o };
    });
}

/** Les `limit` prochains événements (date ≥ today) qu'une règle renommerait. */
export function renamePreview(
    rule: RenameRule,
    occs: SourceOccurrence[],
    today: string,
    limit = 10,
): Array<{
    key: string;
    date: string;
    start: string | null;
    from: string;
    to: string;
}> {
    return occs
        .filter((o) => o.date >= today && renameMatches(rule, o))
        .sort(
            (a, b) =>
                a.date.localeCompare(b.date) ||
                (a.start ?? '').localeCompare(b.start ?? '') ||
                a.key.localeCompare(b.key),
        )
        .slice(0, Math.max(0, limit))
        .map((o) => ({
            key: o.key,
            date: o.date,
            start: o.start,
            from: o.title,
            to: rule.title,
        }));
}
