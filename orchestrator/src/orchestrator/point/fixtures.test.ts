// Fabriques partagées des tests du point ; suffixe `.test` pour rester hors du
// build. Aucune assertion ici.
import type { AgendaItem } from '../../input/routes/calendar';
import type { Event } from '../proactive/events';
import type { MailDecision } from '../proactive/mail/journal';
import type { TechoCard } from '../techo/cards';

/** Vendredi 6 mars 2026, 14:05. */
export const NOW = new Date(2026, 2, 6, 14, 5);
export const at = (day: number, h = 9, m = 0) =>
    new Date(2026, 2, day, h, m).getTime();

export const card = (over: Partial<TechoCard> & { id: string }): TechoCard => ({
    title: `Tâche ${over.id}`,
    body: '',
    tags: [],
    list: null,
    dueDate: null,
    dueTime: null,
    state: 'open',
    doneAt: null,
    createdAt: at(1),
    ...over,
});

export const event = (
    over: Partial<AgendaItem> & { id: string },
): AgendaItem => ({
    title: `Rendez-vous ${over.id}`,
    date: '2026-03-06',
    endDate: null,
    start: over.allDay ? null : '16:00',
    end: null,
    durationMin: over.allDay ? null : 60,
    allDay: false,
    calendar: null,
    calendarId: null,
    location: null,
    meetLink: null,
    mode: 'unknown',
    ruleId: null,
    sources: [],
    sourceIds: [],
    role: 'pro',
    color: null,
    keys: [`k:${over.id}`],
    originalTitle: null,
    nameId: null,
    note: null,
    members: [],
    ...over,
});

export const mail = (
    over: Partial<MailDecision> & { mailId: string },
): MailDecision => ({
    at: at(6),
    from: 'Michel <michel@exemple.fr>',
    subject: `Objet ${over.mailId}`,
    category: 'inbox',
    stage: 'inbox',
    applied: false,
    read: true,
    notify: false,
    ...over,
});

export const held = (over: Partial<Event> & { key: string }): Event => ({
    source: 'koya',
    kind: 'info',
    importance: 'info',
    subject: `Sujet ${over.key}`,
    facts: [],
    at: at(6),
    ...over,
});
