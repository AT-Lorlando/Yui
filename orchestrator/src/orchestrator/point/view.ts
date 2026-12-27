// Le point tel qu'il se montre (page, widget) et se dit (voix). Pur : tout ce
// qui dépend du jour est calculé ici, à la lecture.

import type { NowContext } from '../now/model';
import { hourNotif } from '../proactive/reminders/format';
import { daysBetween, localYmd } from '../schedule/dayPlan';
import type { Suggestion } from './compose';
import {
    byDate,
    byDefault,
    isLate,
    isPressing,
    sectionOf,
    type DoneItem,
    type Point,
    type PointItem,
    type PointKind,
    type PointSource,
} from './model';

export interface PointRow {
    id: string;
    kind: PointKind;
    title: string;
    info: string | null;
    date: string | null;
    time: string | null;
    endTime: string | null;
    /** « en retard de 3 jours », « demain 14:00 », « reçu hier ». */
    when: string | null;
    late: boolean;
    urgent: boolean;
    /** Titre du contexte auquel il est rattaché. */
    context: string | null;
    url: string | null;
}

export interface SuggestionRow
    extends Pick<Suggestion, 'id' | 'kind' | 'title' | 'date'> {
    when: string;
    /** Ce qu'elle prépare ; null quand elle date une tâche existante. */
    about: string | null;
    aboutWhen: string | null;
}

export interface PointView {
    /** null = pas de point (jamais fait, ou effacé). */
    at: number | null;
    headline: string | null;
    todo: PointRow[];
    upcoming: PointRow[];
    done: PointRow[];
    /** Au-delà de ce qui est rendu. */
    more: { todo: number; upcoming: number; done: number };
    suggestions: SuggestionRow[];
    undated: number;
    aside: number;
    /** Sources illisibles, en clair. */
    failed: string[];
    contexts: NowContext[];
}

const MAX = { todo: 15, upcoming: 15, done: 10 };
/** Lignes dites par partie ; le reste est compté. */
export const SPOKEN_MAX = 8;
const SOURCE_NAMES: Record<PointSource, string> = {
    tasks: 'tâches',
    agenda: 'agenda',
    mail: 'mails',
    held: 'retenus',
};

const fr = (o: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat('fr-FR', { ...o, timeZone: 'UTC' });
const WEEKDAY = fr({ weekday: 'long' });
const FULL = fr({ weekday: 'long', day: 'numeric', month: 'long' });

export function dayLabel(date: string, today: string): string {
    const n = daysBetween(today, date);
    const near = { '-1': 'hier', '0': "aujourd'hui", '1': 'demain' }[String(n)];
    if (near) return near;
    const d = new Date(`${date}T12:00:00Z`);
    if (n > 0 && n < 7) return WEEKDAY.format(d);
    return FULL.format(d).replace(' 1 ', ' 1er ');
}

function whenLabel(i: PointItem, now: Date): string | null {
    const today = localYmd(now);
    if (i.date === null) {
        const day = localYmd(new Date(i.at));
        return i.kind === 'task' || day === today
            ? null
            : `reçu ${dayLabel(day, today)}`;
    }
    if (isLate(i, today)) {
        const n = daysBetween(i.date, today);
        return n === 1 ? "en retard d'un jour" : `en retard de ${n} jours`;
    }
    if (i.date < today) return 'en cours';
    const day = dayLabel(i.date, today);
    if (i.kind === 'mail') return `pour ${day}`;
    return i.time ? `${day} ${i.time}` : day;
}

const plural = (n: number, one: string, many = `${one}s`): string =>
    `${n} ${n > 1 ? many : one}`;

function headline(
    todo: PointItem[],
    upcoming: PointItem[],
    complete: boolean,
    now: Date,
): string {
    const today = localYmd(now);
    const late = todo.filter((i) => isLate(i, today)).length;
    const asks = todo.filter((i) => i.ask && !isLate(i, today)).length;
    const pressing = todo.filter(
        (i) => !i.ask && !isLate(i, today) && isPressing(i, today),
    ).length;
    const meetings = upcoming.filter(
        (i) => i.kind === 'event' && i.time !== null && i.date! <= today,
    ).length;
    const todays = [
        pressing && `${pressing} à faire`,
        meetings && `${meetings} rendez-vous`,
    ].filter(Boolean);
    const parts = [
        late && `${late} en retard`,
        todays.length && `${todays.join(' et ')} aujourd'hui`,
        asks && plural(asks, 'demande'),
    ].filter(Boolean);
    if (parts.length) return parts.join(', ');
    return complete ? "Rien d'urgent" : 'Point incomplet';
}

export function renderPoint(
    point: Point | null,
    contexts: NowContext[],
    now: Date,
): PointView {
    const view: PointView = {
        at: null,
        headline: null,
        todo: [],
        upcoming: [],
        done: [],
        more: { todo: 0, upcoming: 0, done: 0 },
        suggestions: [],
        undated: 0,
        aside: 0,
        failed: [],
        contexts,
    };
    if (!point) return view;
    const today = localYmd(now);
    const ended = (i: PointItem) =>
        i.endAt !== null && i.endAt <= now.getTime();
    const contextOf = (i: PointItem): string | null =>
        contexts.find((c) => c.id === point.links[i.id])?.title ?? null;
    const row = (i: PointItem, when = whenLabel(i, now)): PointRow => ({
        id: i.id,
        kind: i.kind,
        title: i.title,
        info: i.info,
        date: i.date,
        time: i.time,
        endTime: i.endTime,
        when,
        late: isLate(i, today),
        urgent: i.urgent,
        context: contextOf(i),
        url: i.url,
    });

    const live = point.items.filter((i) => !ended(i));
    const rank = new Map(point.order.map((id, k) => [id, k]));
    // Inconnu du rangement : un obligatoire est arrivé depuis, il passe devant.
    const place = (i: PointItem) => rank.get(i.id) ?? (i.must ? -1 : 1e6);
    const group = (i: PointItem) =>
        isPressing(i, today) ? 0 : contextOf(i) ? 1 : 2;
    const fallback = byDefault(now);
    const todo = live
        .filter((i) => sectionOf(i, now) === 'todo')
        .sort(
            (a, b) =>
                group(a) - group(b) || place(a) - place(b) || fallback(a, b),
        );
    const upcoming = live
        .filter((i) => sectionOf(i, now) === 'upcoming')
        .sort(byDate);
    // Un rendez-vous de la famille ou une journée entière ne se « fait » pas.
    const over: DoneItem[] = point.items
        .filter((i) => ended(i) && i.must && i.time !== null)
        .map((item) => ({ item, at: item.endAt! }));
    const done = [
        ...new Map(
            [...point.done, ...over].map((d) => [d.item.id, d]),
        ).values(),
    ].sort((a, b) => b.at - a.at);
    const doneRow = ({ item, at }: DoneItem): PointRow => {
        const day = item.kind === 'event' ? item.date! : localYmd(new Date(at));
        const when = [
            day !== today && dayLabel(day, today),
            item.kind === 'event' && item.time,
        ].filter(Boolean);
        return row(item, when.join(' ') || null);
    };

    return {
        ...view,
        at: point.at,
        headline: headline(todo, upcoming, !point.failed.length, now),
        todo: todo.slice(0, MAX.todo).map((i) => row(i)),
        upcoming: upcoming.slice(0, MAX.upcoming).map((i) => row(i)),
        done: done.slice(0, MAX.done).map(doneRow),
        more: {
            todo: Math.max(0, todo.length - MAX.todo),
            upcoming: Math.max(0, upcoming.length - MAX.upcoming),
            done: Math.max(0, done.length - MAX.done),
        },
        suggestions: point.suggestions
            .filter((s) => s.date >= today)
            .map((s) => ({
                id: s.id,
                kind: s.kind,
                title: s.title,
                date: s.date,
                when: dayLabel(s.date, today),
                about: s.kind === 'date' ? null : s.source.title,
                aboutWhen: s.kind === 'date' ? null : whenLabel(s.source, now),
            })),
        undated: point.undated,
        aside: point.aside,
        failed: point.failed.map((s) => SOURCE_NAMES[s]),
    };
}

/** Sans adresse web, l'heure dite « à 14h ». */
const say = (s: string): string =>
    s
        .replace(/https?:\/\/\S+/g, '')
        .replace(/ (\d\d:\d\d)$/, (_, t: string) => ` à ${hourNotif(t)}`)
        .replace(/ · /g, ', ')
        .replace(/\s+/g, ' ')
        .trim() || 'un lien';

/** Le point en quelques phrases, sans mise en forme : voix, chat, anciens APK. */
export function pointText(v: PointView): string {
    if (v.at === null) return "Il n'y a pas de point en cours.";
    const spoken = (
        label: string,
        rows: PointRow[],
        more: number,
        one: (r: PointRow) => string,
    ): string | null => {
        if (!rows.length) return null;
        const rest = rows.length + more - SPOKEN_MAX;
        const shown = rows.slice(0, SPOKEN_MAX).map(one);
        if (rest > 0) shown.push(`et ${plural(rest, 'autre')}`);
        return `${label} : ${shown.join(' ; ')}.`;
    };
    const todo = (r: PointRow) =>
        `${say(r.title)}${
            r.kind === 'mail' && r.info ? ` (${say(r.info)})` : ''
        }${r.when ? `, ${say(r.when)}` : ''}${
            r.urgent && !r.late ? ', urgent' : ''
        }`;
    const upcoming = (r: PointRow) =>
        [
            r.when && say(r.when),
            say(r.title),
            r.kind === 'event' && r.info && say(r.info),
        ]
            .filter(Boolean)
            .join(', ');
    const lines = [
        `${say(v.headline ?? '')}.`,
        spoken('À traiter', v.todo, v.more.todo, todo),
        spoken('À venir', v.upcoming, v.more.upcoming, upcoming),
        spoken('Fait', v.done, v.more.done, (r) => say(r.title)),
        ...v.suggestions.map((s) => {
            const about = [s.about, s.aboutWhen].flatMap((x) =>
                x ? say(x) : [],
            );
            return `Proposition : ${say(s.title)}, ${s.when}${
                about.length ? ` (pour ${about.join(', ')})` : ''
            }.`;
        }),
        v.undated > 0 && `${plural(v.undated, 'tâche')} sans date.`,
        v.aside > 0 &&
            `${plural(
                v.aside,
                'élément effacé, laissé',
                'éléments effacés, laissés',
            )} de côté.`,
        v.failed.length > 0 && `Pas pu lire : ${v.failed.join(', ')}.`,
    ];
    return lines.filter(Boolean).join('\n');
}
