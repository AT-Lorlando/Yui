// Fusion prudente des doublons (pur). Deux occurrences sont fusionnées si et
// seulement si : sources DIFFÉRENTES, même créneau (à la minute ; journée
// entière = mêmes dates), et un titre générique ou deux titres presque
// identiques. Transitif par union-find, mais un groupe ne contient JAMAIS deux
// occurrences d'une même source, ni les deux bouts d'une paire « ne pas
// fusionner » — anti-but : fusionner deux rendez-vous réellement distincts.

import { createHash } from 'crypto';
import { CalendarSource, ROLE_RANK, SourceRole, UnmergePair } from './model';
import type { SourceOccurrence } from './occurrence';
import { fold } from './rename';

/** Titres qui ne disent rien (forme pliée : sans accents, minuscules). */
export const GENERIC_TITLES: string[] = [
    'evenement pro',
    'occupe',
    'busy',
    'pas disponible',
    'tentative',
    'provisoire',
    '(sans titre)',
    'professional meeting',
];

/** Plié, préfixe « [..] » retiré, ponctuation → espace, espaces réduits. */
export function normalizeTitle(t: string): string {
    let s = fold(t ?? '');
    while (/^\[[^\]]*\]/.test(s)) s = s.replace(/^\[[^\]]*\]\s*/, '');
    return s
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

const GENERIC_SET = new Set(GENERIC_TITLES.map(normalizeTitle));

export function isGenericTitle(t: string): boolean {
    const n = normalizeTitle(t);
    return n === '' || GENERIC_SET.has(n);
}

export function sameSlot(a: SourceOccurrence, b: SourceOccurrence): boolean {
    if (a.allDay !== b.allDay) return false;
    if (a.date !== b.date) return false;
    if (a.allDay) return (a.endDate ?? a.date) === (b.endDate ?? b.date);
    return (
        a.start !== null &&
        a.start === b.start &&
        (a.durationMin ?? 0) === (b.durationMin ?? 0)
    );
}

/** Inclusion seulement si le plus court fait au moins 4 caractères. */
const MIN_INCLUDED = 4;

function nearIdentical(a: string, b: string): boolean {
    const x = normalizeTitle(a);
    const y = normalizeTitle(b);
    if (!x || !y) return false;
    if (x === y) return true;
    const [short, long] = x.length <= y.length ? [x, y] : [y, x];
    return short.length >= MIN_INCLUDED && long.includes(short);
}

export function mergeable(a: SourceOccurrence, b: SourceOccurrence): boolean {
    if (a.sourceId === b.sourceId) return false;
    if (!sameSlot(a, b)) return false;
    return (
        isGenericTitle(a.title) ||
        isGenericTitle(b.title) ||
        nearIdentical(a.title, b.title)
    );
}

/** Clé stable d'un événement unifié : hash court des identités triées. */
export function unifiedKey(memberKeys: string[]): string {
    return createHash('sha1')
        .update([...memberKeys].sort().join('|'))
        .digest('hex')
        .slice(0, 16);
}

export interface UnifiedEvent {
    key: string;
    members: SourceOccurrence[];
    winner: SourceOccurrence;
    /** Ordre de la config. */
    sourceIds: string[];
    title: string;
    date: string;
    endDate: string | null;
    start: string | null;
    durationMin: number | null;
    allDay: boolean;
    location: string | null;
    description: string | null;
    meetLink: string | null;
    attendees: string[];
    ruleId: string | null;
    role: SourceRole;
    /** Trajet en train regroupé (trains.ts). */
    trip?: import('./trains').TrainTrip;
    /** Nom affiché posé depuis l'app : titre d'origine et id du nom. */
    originalTitle?: string;
    nameId?: string;
}

function slotKey(o: SourceOccurrence): string {
    return o.allDay
        ? `D|${o.date}|${o.endDate ?? o.date}`
        : `T|${o.date}|${o.start}|${o.durationMin ?? 0}`;
}

export function mergeOccurrences(
    occs: SourceOccurrence[],
    sources: CalendarSource[],
    unmerge: UnmergePair[],
): UnifiedEvent[] {
    const order = new Map(sources.map((s, i) => [s.id, i]));
    const rank = (id: string) => order.get(id) ?? Number.MAX_SAFE_INTEGER;
    const byConfig = (a: SourceOccurrence, b: SourceOccurrence) =>
        rank(a.sourceId) - rank(b.sourceId) || a.key.localeCompare(b.key);

    // Une identité n'apparaît qu'une fois (la première gagne).
    const seen = new Set<string>();
    const list: SourceOccurrence[] = [];
    for (const o of [...occs].sort((a, b) => a.key.localeCompare(b.key))) {
        if (seen.has(o.key)) continue;
        seen.add(o.key);
        list.push(o);
    }

    const forbidden = new Map<string, Set<string>>();
    for (const p of unmerge) {
        if (!forbidden.has(p.a)) forbidden.set(p.a, new Set());
        if (!forbidden.has(p.b)) forbidden.set(p.b, new Set());
        forbidden.get(p.a)!.add(p.b);
        forbidden.get(p.b)!.add(p.a);
    }

    // Union-find ; chaque racine porte la liste de ses membres.
    const parent = list.map((_, i) => i);
    const groups = new Map<number, number[]>(list.map((_, i) => [i, [i]]));
    const find = (i: number): number => {
        while (parent[i] !== i) {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }
        return i;
    };
    const tryUnion = (i: number, j: number) => {
        const ri = find(i);
        const rj = find(j);
        if (ri === rj) return;
        const gi = groups.get(ri)!;
        const gj = groups.get(rj)!;
        const srcI = new Set(gi.map((k) => list[k].sourceId));
        if (gj.some((k) => srcI.has(list[k].sourceId))) return;
        for (const k of gi) {
            const f = forbidden.get(list[k].key);
            if (f && gj.some((m) => f.has(list[m].key))) return;
        }
        // Un générique peut rejoindre un groupe, jamais faire le pont entre
        // deux vrais titres différents (« Point Airbus » ≠ « Dentiste »).
        const realI = gi.filter((k) => !isGenericTitle(list[k].title));
        const realJ = gj.filter((k) => !isGenericTitle(list[k].title));
        for (const a of realI)
            for (const b of realJ)
                if (!nearIdentical(list[a].title, list[b].title)) return;
        parent[rj] = ri;
        groups.set(ri, gi.concat(gj));
        groups.delete(rj);
    };

    // Paires candidates par créneau, dans l'ordre des clés triées.
    const buckets = new Map<string, number[]>();
    list.forEach((o, i) => {
        const k = slotKey(o);
        if (!buckets.has(k)) buckets.set(k, []);
        buckets.get(k)!.push(i);
    });
    for (const idx of buckets.values()) {
        if (idx.length < 2) continue;
        for (let x = 0; x < idx.length; x++)
            for (let y = x + 1; y < idx.length; y++)
                if (mergeable(list[idx[x]], list[idx[y]]))
                    tryUnion(idx[x], idx[y]);
    }

    const roleOf = (id: string): SourceRole =>
        sources.find((s) => s.id === id)?.role ?? 'perso';

    const out: UnifiedEvent[] = [];
    for (const members of groups.values()) {
        const ms = members.map((k) => list[k]).sort(byConfig);
        const pool = ms.filter((m) => !isGenericTitle(m.title));
        const candidates = pool.length ? pool : ms;
        const winner = [...candidates].sort(
            (a, b) =>
                (b.title ?? '').trim().length - (a.title ?? '').trim().length ||
                byConfig(a, b),
        )[0];
        const others = ms.filter((m) => m !== winner);
        const firstNonNull = <T>(f: (o: SourceOccurrence) => T | null) => {
            for (const o of [winner, ...others]) {
                const v = f(o);
                if (v !== null && v !== undefined) return v;
            }
            return null;
        };
        let location: string | null = null;
        for (const o of [winner, ...others]) {
            const l = o.location?.trim();
            if (l && (!location || l.length > location.length)) location = l;
        }
        let role: SourceRole = roleOf(ms[0].sourceId);
        for (const m of ms) {
            const r = roleOf(m.sourceId);
            if (ROLE_RANK[r] > ROLE_RANK[role]) role = r;
        }
        out.push({
            key: unifiedKey(ms.map((m) => m.key)),
            members: ms,
            winner,
            sourceIds: [...new Set(ms.map((m) => m.sourceId))],
            title: winner.title,
            date: winner.date,
            endDate: winner.endDate,
            start: winner.start,
            durationMin: winner.durationMin,
            allDay: winner.allDay,
            location,
            description: winner.description,
            meetLink: firstNonNull((o) => o.meetLink),
            attendees: [...winner.attendees],
            ruleId: firstNonNull((o) => o.ruleId),
            role,
        });
    }
    return out.sort(
        (a, b) =>
            a.date.localeCompare(b.date) ||
            Number(b.allDay) - Number(a.allDay) ||
            (a.start ?? '').localeCompare(b.start ?? '') ||
            a.title.localeCompare(b.title) ||
            a.key.localeCompare(b.key),
    );
}
