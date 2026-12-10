// Trajets en train (pur) : Gmail crée un événement par billet (« Train to
// Montpellier Saint-Roch », lieu = gare de départ, 60 min par défaut, aucune
// heure d'arrivée) et souvent un de plus pour la réservation entière, au même
// départ. Les trains d'une même journée qui se suivent deviennent UN trajet :
// « Train Lyon Part-Dieu → Toulouse Matabiau », correspondances listées.
// Appliqué après la fusion, avant les noms affichés.

import type { UnifiedEvent } from './merge';
import { fold } from './rename';

const TRAIN_RE =
    /^\s*(?:train|tgv|ter|ouigo|intercit[eé]s)\s+(?:to|vers|pour|à destination de|a destination de)\s+(.+?)\s*$/i;
/** Texte posé par Google sur les événements créés depuis un mail. */
const FROM_MAIL_RE =
    /cr[ée]{2}\s+à\s+partir\s+d'un\s+e-?mail|created from an email|from gmail/i;

export interface TrainLeg {
    from: string;
    to: string;
    start: string;
}

export interface TrainTrip {
    from: string;
    to: string;
    /** Gares de correspondance, dans l'ordre. */
    via: string[];
    legs: TrainLeg[];
    /** Heures venues de Gmail : seule l'heure de départ est sûre. */
    arrivalUnknown: boolean;
}

/** Destination d'un titre de train, sinon null. */
export function trainDestination(title: string): string | null {
    const m = TRAIN_RE.exec(title);
    return m ? m[1] : null;
}

/** Même gare (accents, casse, tirets et espaces ignorés). */
export function sameStation(a: string, b: string): boolean {
    const n = (s: string) => fold(s).replace(/[\s\-'’.]+/g, '');
    return n(a) === n(b);
}

/** Écart maximal entre deux départs d'un même trajet (durée du tronçon inconnue). */
const MAX_CONNECTION_MIN = 6 * 60;

const toMin = (hm: string) => {
    const [h, m] = hm.split(':').map(Number);
    return h * 60 + m;
};

function isLeg(u: UnifiedEvent): boolean {
    return (
        !u.allDay &&
        !!u.start &&
        !!u.location &&
        !u.ruleId &&
        trainDestination(u.title) !== null
    );
}

function legOf(u: UnifiedEvent): TrainLeg {
    return {
        from: u.location!,
        to: trainDestination(u.title)!,
        start: u.start!,
    };
}

/** Description d'un trajet (pour le LLM et la fiche). */
export function tripSummary(t: TrainTrip): string {
    const parts = [`départ ${t.legs[0].start} de ${t.from}`];
    if (t.via.length)
        parts.push(
            `correspondance${t.via.length > 1 ? 's' : ''} à ${t.via.join(
                ', ',
            )}`,
        );
    if (t.arrivalUnknown) parts.push("heure d'arrivée inconnue");
    return `Trajet en train : ${parts.join(' ; ')}.`;
}

function buildTrip(group: UnifiedEvent[]): TrainTrip {
    const legs = group
        .map(legOf)
        .sort((a, b) => a.start.localeCompare(b.start));
    const from = legs[0].from;
    const firstStart = legs[0].start;
    const isOrigin = (s: string) => legs.some((l) => sameStation(l.from, s));
    // Destinations qui ne sont le départ d'aucun tronçon : finales possibles.
    const ends = legs.filter((l) => !isOrigin(l.to));
    // La réservation entière part de l'origine à la même heure : elle donne
    // la vraie destination (le dernier tronçon peut manquer).
    const whole = ends.find(
        (l) =>
            legs.length > 1 &&
            sameStation(l.from, from) &&
            l.start === firstStart,
    );
    const to = (whole ?? ends[ends.length - 1] ?? legs[legs.length - 1]).to;
    const via: string[] = [];
    const add = (s: string) => {
        if (sameStation(s, from) || sameStation(s, to)) return;
        if (!via.some((v) => sameStation(v, s))) via.push(s);
    };
    for (const l of legs) {
        if (l === whole) continue;
        add(l.from);
        add(l.to);
    }
    const arrivalUnknown = group.some((u) =>
        FROM_MAIL_RE.test(u.description ?? ''),
    );
    return { from, to, via, legs, arrivalUnknown };
}

/** Regroupe les tronçons d'une même journée qui se suivent. */
export function groupTrainTrips(events: UnifiedEvent[]): UnifiedEvent[] {
    const legsByDay = new Map<string, number[]>();
    events.forEach((u, i) => {
        if (!isLeg(u)) return;
        const list = legsByDay.get(u.date) ?? [];
        list.push(i);
        legsByDay.set(u.date, list);
    });
    if (legsByDay.size === 0) return events;

    const replaced = new Map<number, UnifiedEvent | null>();
    for (const idx of legsByDay.values()) {
        // Union-find : même départ (gare + heure) ou arrivée → départ suivant.
        const parent = idx.map((_, k) => k);
        const find = (k: number): number =>
            parent[k] === k ? k : (parent[k] = find(parent[k]));
        const join = (a: number, b: number) => {
            parent[find(a)] = find(b);
        };
        const legs = idx.map((i) => legOf(events[i]));
        for (let a = 0; a < legs.length; a++)
            for (let b = 0; b < legs.length; b++) {
                if (a === b) continue;
                const A = legs[a];
                const B = legs[b];
                if (A.start === B.start && sameStation(A.from, B.from))
                    join(a, b);
                else if (
                    sameStation(A.to, B.from) &&
                    B.start > A.start &&
                    toMin(B.start) - toMin(A.start) <= MAX_CONNECTION_MIN &&
                    // un retour vers le départ est un autre trajet
                    !sameStation(B.to, A.from)
                )
                    join(a, b);
            }
        const groups = new Map<number, number[]>();
        idx.forEach((_, k) => {
            const r = find(k);
            groups.set(r, [...(groups.get(r) ?? []), k]);
        });
        for (const ks of groups.values()) {
            const group = ks.map((k) => events[idx[k]]);
            const trip = buildTrip(group);
            const first = [...group].sort((a, b) =>
                a.start!.localeCompare(b.start!),
            )[0];
            const lastStart = trip.legs[trip.legs.length - 1].start;
            const lastEnd = Math.max(
                ...group.map((u) => toMin(u.start!) + (u.durationMin ?? 60)),
            );
            // Arrivée inconnue : le bloc couvre jusqu'au dernier départ + 1 h.
            const end = trip.arrivalUnknown ? toMin(lastStart) + 60 : lastEnd;
            const merged: UnifiedEvent = {
                ...first,
                title: `Train ${trip.from} → ${trip.to}`,
                members: group.flatMap((u) => u.members),
                sourceIds: [...new Set(group.flatMap((u) => u.sourceIds))],
                location: trip.from,
                durationMin: Math.max(end - toMin(first.start!), 1),
                description: tripSummary(trip),
                trip,
            };
            ks.forEach((k, n) => replaced.set(idx[k], n === 0 ? merged : null));
        }
    }
    const out: UnifiedEvent[] = [];
    events.forEach((u, i) => {
        if (!replaced.has(i)) out.push(u);
        else {
            const r = replaced.get(i);
            if (r) out.push(r);
        }
    });
    return out;
}
