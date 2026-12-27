// Le point : une liste unique tirée de Techō, de l'agenda, du courrier et des
// retenus. Un élément est recopié de sa source ; ce qui dépend du jour (retard,
// « demain », partie) se calcule à la lecture, jamais à l'écriture.

import { localYmd } from '../schedule/dayPlan';
import type { Suggestion } from './compose';

export const SOURCES = ['tasks', 'agenda', 'mail', 'held'] as const;
export type PointSource = (typeof SOURCES)[number];
export type PointKind = 'task' | 'event' | 'mail' | 'held';

export interface PointItem {
    /** `task:<carte>`, `event:<clé>`, `mail:<message>`, `held:<source>:<clé>`. */
    id: string;
    /** Toutes ses identités : le même rendez-vous a une clé par agenda, un mail
     *  retenu est aussi un mail. */
    ids: string[];
    kind: PointKind;
    title: string;
    info: string | null;
    /** Échéance, ou début d'un rendez-vous (heure locale). */
    date: string | null;
    time: string | null;
    endTime: string | null;
    /** Fin d'un rendez-vous, epoch ms. */
    endAt: number | null;
    urgent: boolean;
    /** Un mail qui demande un geste. */
    ask: boolean;
    /** Le rangement ne peut pas l'écarter. */
    must: boolean;
    /** Montré seulement si le rangement le rattache à un contexte. */
    linkedOnly: boolean;
    /** Ce qui, en changeant, le fait revenir après « Effacer ». */
    fp: string;
    /** Arrivée ou création, epoch ms. */
    at: number;
    url: string | null;
}

export const isLate = (i: PointItem, today: string): boolean =>
    i.kind !== 'event' && i.date !== null && i.date < today;

/** En retard, urgent ou du jour. */
export const isPressing = (i: PointItem, today: string): boolean =>
    i.urgent || (i.date !== null && i.date <= today);

export function sectionOf(i: PointItem, now: Date): 'todo' | 'upcoming' {
    if (i.kind === 'event') return 'upcoming';
    if (i.kind !== 'task' || i.date === null) return 'todo';
    return isPressing(i, localYmd(now)) ? 'todo' : 'upcoming';
}

/** Par date puis heure ; la journée entière d'abord, sans date à la fin. */
export const byDate = (a: PointItem, b: PointItem): number =>
    (a.date ?? '9999').localeCompare(b.date ?? '9999') ||
    (a.time ?? '').localeCompare(b.time ?? '');

/** Ordre de « À traiter » sans rangement : retard, urgent, du jour, demande,
 *  mail important, retenu, le reste. */
export function byDefault(now: Date) {
    const today = localYmd(now);
    const rank = (i: PointItem): number =>
        isLate(i, today)
            ? 0
            : i.urgent
            ? 1
            : i.date === today
            ? 2
            : i.ask
            ? 3
            : i.kind === 'mail'
            ? 4
            : i.kind === 'held'
            ? 5
            : 6;
    // Une échéance sans heure vaut pour la fin de la journée.
    const due = (i: PointItem) => `${i.date ?? '9999'} ${i.time ?? '24:00'}`;
    return (a: PointItem, b: PointItem): number =>
        rank(a) - rank(b) || due(a).localeCompare(due(b)) || b.at - a.at;
}

export interface DoneItem {
    item: PointItem;
    /** Fait à, epoch ms. */
    at: number;
}

/** Le dernier point : ce qui est montré, avec les choix du rangement. */
export interface Point {
    at: number;
    /** « Fait » commence ici. */
    since: number;
    items: PointItem[];
    done: DoneItem[];
    order: string[];
    /** Élément → contexte. */
    links: Record<string, string>;
    suggestions: Suggestion[];
    /** Tâches sans date dans Techō. */
    undated: number;
    /** Effacés, laissés de côté par ce point. */
    aside: number;
    /** Sources illisibles à la dernière lecture. */
    failed: PointSource[];
}
