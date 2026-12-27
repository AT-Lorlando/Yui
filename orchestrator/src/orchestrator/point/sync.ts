// Le point relu : mêmes choix, faits du moment. Une source illisible garde sa
// dernière valeur connue et se dit ; elle ne vide jamais rien.

import type { AgendaItem } from '../../input/routes/calendar';
import type { Event } from '../proactive/events';
import type { MailDecision } from '../proactive/mail/journal';
import { localYmd } from '../schedule/dayPlan';
import { isTask, type TechoCard } from '../techo/cards';
import type { Suggestion } from './compose';
import { handledSince, isMuted, type Marks } from './marks';
import {
    SOURCES,
    type DoneItem,
    type Point,
    type PointItem,
    type PointSource,
} from './model';
import {
    agendaItems,
    eventItems,
    pastEvents,
    taskItem,
    taskItems,
} from './select';

/** Les sources du moment ; null = illisible. */
export interface Fresh {
    /** Ouvertes et faites. */
    cards: TechoCard[] | null;
    events: AgendaItem[] | null;
    /** false = un agenda n'a pas pu être relu : l'absent n'est pas annulé. */
    eventsComplete: boolean;
    /** Un agenda ne répond plus : ses événements datent de sa dernière lecture. */
    eventsLate: boolean;
    mails: MailDecision[] | null;
    /** Le courrier ne relève plus la boîte. */
    mailsLate: boolean;
    held: Event[] | null;
}

const same = (a: PointItem) => (b: PointItem) =>
    a.ids.some((id) => b.ids.includes(id));

/** Tâches faites depuis `since`. */
const doneTasks = (cards: TechoCard[], since: number, now: Date): DoneItem[] =>
    cards
        .filter(
            (c) => c.state === 'done' && isTask(c) && (c.doneAt ?? 0) >= since,
        )
        .map((c) => ({ item: taskItem(c, now), at: c.doneAt! }));

export function syncPoint(
    p: Point,
    fresh: Fresh,
    marks: Marks,
    now: Date,
): Point {
    const today = localYmd(now);
    const failed = new Set<PointSource>();
    if (!fresh.mails || fresh.mailsLate) failed.add('mail');
    if (!fresh.held) failed.add('held');
    const visible = (i: PointItem) => !isMuted(i, marks, now);
    const kindOf = (kind: PointItem['kind']) =>
        p.items.filter((i) => i.kind === kind);

    const open = fresh.cards && taskItems(fresh.cards, now);
    let tasks = kindOf('task');
    let done = p.done.filter((d) => d.item.kind === 'task');
    let undated = p.undated;
    if (open && fresh.cards) {
        // Décochée, une tâche faite redevient à faire.
        const shown = new Set(
            [...tasks, ...done.map((d) => d.item)].map((i) => i.id),
        );
        tasks = open.filter((i) => shown.has(i.id) || (i.must && visible(i)));
        done = doneTasks(fresh.cards, p.since, now);
        undated = open.filter((i) => i.date === null && !i.urgent).length;
    } else failed.add('tasks');

    const read = fresh.events && agendaItems(fresh.events, now);
    let events = kindOf('event');
    const past = p.done.filter((d) => d.item.kind === 'event');
    if (read && fresh.events) {
        events = events.flatMap((i) => {
            // Lu sous une autre clé, il garde son nom : ses choix y tiennent.
            const found = read.find(same(i));
            if (found)
                return [{ ...found, id: i.id, ids: [...found.ids, i.id] }];
            // La lecture part d'aujourd'hui : ce qui a commencé avant reste.
            return fresh.eventsComplete && i.date! >= today ? [] : [i];
        });
        events.push(
            ...eventItems(fresh.events, now).filter(
                (i) => i.must && visible(i) && !events.some(same(i)),
            ),
        );
        const known = [...events, ...past.map((d) => d.item)];
        past.push(
            ...pastEvents(fresh.events, p.since, now)
                .filter((i) => !known.some(same(i)))
                .map((item) => ({ item, at: item.endAt! })),
        );
    }
    if (!read || !fresh.eventsComplete || fresh.eventsLate)
        failed.add('agenda');

    /** L'origine d'une suggestion, si elle la justifie encore. */
    const origin = (s: Suggestion): PointItem | null => {
        if (s.source.kind === 'task') {
            if (!open) return s.source;
            const found = open.find(same(s.source));
            return found && (s.kind === 'create' || found.date === null)
                ? found
                : null;
        }
        if (s.source.kind === 'event') {
            const found = read?.find(same(s.source));
            if (found) return found.endAt! > now.getTime() ? found : null;
            return read && fresh.eventsComplete ? null : s.source;
        }
        return visible(s.source) ? s.source : null;
    };
    const suggestions = p.suggestions.flatMap((s) => {
        const source = s.date >= today ? origin(s) : null;
        if (!source) return [];
        const tooLate =
            source.date !== null &&
            source.date >= today &&
            s.date > source.date;
        return tooLate ? [] : [{ ...s, source }];
    });

    return {
        ...p,
        items: [
            ...tasks,
            ...events,
            ...[...kindOf('mail'), ...kindOf('held')].filter(visible),
        ],
        done: [...done, ...past, ...handledSince(marks, p.since)],
        undated,
        suggestions,
        failed: SOURCES.filter((s) => failed.has(s)),
    };
}
