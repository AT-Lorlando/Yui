// Ce qui peut entrer dans le point, source par source. Pur : aucune lecture ici.

import type { AgendaItem } from '../../input/routes/calendar';
import { VISIO_PLACE_RE } from '../agendaSecretary';
import { fold } from '../calendarSources/rename';
import { senderName } from '../proactive/connectors/mail';
import { eventKey, type Event } from '../proactive/events';
import { isAwaited, type MailDecision } from '../proactive/mail/journal';
import { addDays, localYmd } from '../schedule/dayPlan';
import { isTask, isUrgent, techoCardUrl, type TechoCard } from '../techo/cards';
import { clipWords } from '../text';
import { byDate, type PointItem } from './model';

/** Une échéance entre dans le point à partir de J−3. */
export const DUE_SOON_DAYS = 3;
const MAIL_DAYS = 7;
const MAIL_READ_DAYS = 3;
const INFO_MAX = 120;
const DAY_MS = 86_400_000;

const EMPTY = {
    info: null,
    date: null,
    time: null,
    endTime: null,
    endAt: null,
    urgent: false,
    ask: false,
    must: false,
    linkedOnly: false,
    url: null,
};

const info = (...parts: Array<string | null | undefined>): string | null =>
    clipWords(parts.filter(Boolean).join(' · '), INFO_MAX) || null;

export function taskItem(c: TechoCard, now: Date): PointItem {
    const today = localYmd(now);
    const urgent = isUrgent(c);
    const must =
        urgent ||
        (c.dueDate !== null && c.dueDate <= addDays(today, DUE_SOON_DAYS));
    const id = `task:${c.id}`;
    return {
        ...EMPTY,
        id,
        ids: [id],
        kind: 'task',
        title: c.title,
        info: info(c.body.split('\n').find((l) => l.trim())),
        date: c.dueDate,
        time: c.dueTime,
        urgent,
        must,
        linkedOnly: !must,
        fp: [c.title, c.dueDate ?? '', c.dueTime ?? '', urgent].join('|'),
        at: c.createdAt,
        url: techoCardUrl(c.id),
    };
}

export const taskItems = (cards: TechoCard[], now: Date): PointItem[] =>
    cards
        .filter((c) => c.state === 'open' && isTask(c))
        .map((c) => taskItem(c, now));

function instant(date: string, hhmm = '00:00', addMin = 0): number {
    const [y, m, d] = date.split('-').map(Number);
    const [h, min] = hhmm.split(':').map(Number);
    return new Date(y, m - 1, d, h, min + addMin).getTime();
}

/** Fin réelle ; une heure par défaut, minuit pour une journée entière. */
const endOf = (e: AgendaItem): number =>
    e.start === null
        ? instant(addDays(e.endDate ?? e.date, 1))
        : instant(e.date, e.start, e.durationMin ?? 60);

const URL_RE = /https?:\/\/\S+/g;

function eventItem(e: AgendaItem, now: Date): PointItem {
    const ids = [...e.keys].sort().concat(e.id);
    const place = (e.location ?? '').replace(URL_RE, '').trim();
    const visio = e.mode === 'visio' ? 'visio' : null;
    return {
        ...EMPTY,
        id: `event:${ids[0]}`,
        ids: ids.map((k) => `event:${k}`),
        kind: 'event',
        title: e.title,
        info: info(place && !VISIO_PLACE_RE.test(fold(place)) ? place : visio),
        date: e.date,
        time: e.start,
        endTime: e.end,
        endAt: endOf(e),
        must: e.role !== 'famille' && e.date <= addDays(localYmd(now), 1),
        fp: [e.title, e.date, e.start, e.end, e.location].join('|'),
        at: 0,
        url: e.meetLink ?? e.location?.match(URL_RE)?.[0] ?? null,
    };
}

/** Chacun une fois (l'agenda répète un événement de plusieurs jours sur chacun
 *  d'eux), terminé ou non, hors agendas ignorés. */
export function agendaItems(events: AgendaItem[], now: Date): PointItem[] {
    const seen = new Set<string>();
    return events
        .filter((e) => {
            const key = `${e.id}|${e.date}`;
            if (e.role === 'ignore' || seen.has(key)) return false;
            seen.add(key);
            return true;
        })
        .map((e) => eventItem(e, now));
}

/** Rendez-vous non terminés ; d'un titre répété, seulement son prochain jour. */
export function eventItems(events: AgendaItem[], now: Date): PointItem[] {
    const next = new Map<string, string>();
    return agendaItems(events, now)
        .filter((i) => i.endAt! > now.getTime())
        .sort(byDate)
        .filter((i) => {
            const key = fold(i.title);
            if (!next.has(key)) next.set(key, i.date!);
            return next.get(key) === i.date;
        });
}

/** Rendez-vous terminés entre `since` et maintenant : heure fixe, hors famille. */
export const pastEvents = (
    events: AgendaItem[],
    since: number,
    now: Date,
): PointItem[] =>
    agendaItems(
        events.filter((e) => e.start !== null && e.role !== 'famille'),
        now,
    )
        .filter((i) => i.endAt! > since && i.endAt! <= now.getTime())
        .sort((a, b) => b.endAt! - a.endAt!);

const PREFIX = /^((re|tr|fw|fwd)\s*:\s*)+/;

/** Une conversation : même expéditeur, même objet sans « Re: ». */
const threadOf = (d: MailDecision): string =>
    `${(/<([^>]+)>/.exec(d.from)?.[1] ?? d.from).trim().toLowerCase()}|${fold(
        d.subject,
    ).replace(PREFIX, '')}`;

/** Mails lus par le courrier, un par conversation : sa dernière demande (un
 *  « merci » n'y répond pas), sinon son dernier mail. */
export function mailItems(decisions: MailDecision[], now: Date): PointItem[] {
    const today = localYmd(now);
    const within = (d: MailDecision, days: number) =>
        now.getTime() - d.at <= days * DAY_MS;
    const threads = new Map<string, MailDecision>();
    for (const d of [...decisions].sort((a, b) => b.at - a.at)) {
        if (
            !d.read ||
            d.stage === 'spam' ||
            d.stage === 'trash' ||
            !(within(d, MAIL_DAYS) || isAwaited(d, today))
        )
            continue;
        const thread = threadOf(d);
        const kept = threads.get(thread);
        if (!kept || (d.ask && !kept.ask)) threads.set(thread, d);
    }
    return [...threads.values()]
        .filter((d) => d.ask || d.notify || within(d, MAIL_READ_DAYS))
        .sort((a, b) => b.at - a.at)
        .map((d) => {
            const subject = d.subject.trim() || '(sans objet)';
            // « Alarme ce matin » ne presse que le jour même.
            const fresh = localYmd(new Date(d.at)) === today;
            const id = `mail:${d.mailId}`;
            return {
                ...EMPTY,
                id,
                ids: [id],
                kind: 'mail' as const,
                title: d.ask ?? subject,
                info: info(senderName(d.from), d.ask ? subject : d.reason),
                date: d.dueAt ?? null,
                urgent: fresh && d.urgency === 'now',
                ask: Boolean(d.ask),
                must: Boolean(d.ask || (d.notify && fresh)),
                linkedOnly: !d.ask && !d.notify,
                fp: '',
                at: d.at,
            };
        });
}

const IMPORTANCE = { critique: 0, urgent: 1, utile: 2, info: 3 };
/** Un mail retenu est aussi dans le journal du courrier. */
const HELD_MAIL = /^mail:mail-(?:info|notify)-(.+)$/;

/** Retenus de la secrétaire, les plus importants puis les plus récents. */
export const heldItems = (events: Event[]): PointItem[] =>
    [...events]
        .sort(
            (a, b) =>
                IMPORTANCE[a.importance] - IMPORTANCE[b.importance] ||
                b.at - a.at,
        )
        .map((e) => {
            const key = eventKey(e);
            const facts = e.facts.filter((f) => !f.startsWith('nature:'));
            const mail = HELD_MAIL.exec(key)?.[1];
            return {
                ...EMPTY,
                id: `held:${key}`,
                ids: [`held:${key}`, ...(mail ? [`mail:${mail}`] : [])],
                kind: 'held' as const,
                title: e.subject,
                info: info(facts[0]),
                urgent: IMPORTANCE[e.importance] < 2,
                must: e.importance !== 'info',
                // Un mail ne change pas : traité ici, il l'est partout.
                fp: mail ? '' : [e.subject, ...facts].join('|'),
                at: e.at,
                url: e.link ?? null,
            };
        });

/** Vu par deux sources, un élément n'a qu'une ligne, sous toutes ses
 *  identités : demande ou alerte, le mail ; simple information, le retenu. */
export function uniqueItems(items: PointItem[]): PointItem[] {
    const weight = (i: PointItem) =>
        i.linkedOnly ? 2 : i.kind === 'held' ? 1 : 0;
    const out: PointItem[] = [];
    for (const i of [...items].sort((a, b) => weight(a) - weight(b))) {
        const twin = out.find((o) => o.ids.some((id) => i.ids.includes(id)));
        if (twin) twin.ids = [...new Set([...twin.ids, ...i.ids])];
        else out.push({ ...i });
    }
    return out;
}
