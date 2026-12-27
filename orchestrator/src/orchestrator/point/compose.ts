// Rangement du point par le LLM. Il reçoit des noms courts et rend des noms :
// il ordonne, écarte, rattache, suggère. Aucun fait ne vient de lui.

import { createHash } from 'crypto';
import { extractJson } from '../agendaSecretary';
import type { NowContext } from '../now/model';
import { addDays, isYmd, localYmd } from '../schedule/dayPlan';
import { clipWords } from '../text';
import type { PointItem } from './model';

export interface Suggestion {
    /** Adresse dans l'API. */
    id: string;
    /** Créer une tâche, ou dater celle dont elle vient. */
    kind: 'create' | 'date';
    /** L'élément d'où elle vient, tel que lu la dernière fois. */
    source: PointItem;
    title: string;
    date: string;
}

export interface Choices {
    /** Identifiants de « À traiter », le plus important d'abord. */
    order: string[];
    drop: string[];
    /** Élément → contexte. */
    links: Record<string, string>;
    suggest: Suggestion[];
}

export interface ComposeInput {
    items: PointItem[];
    contexts: NowContext[];
    now: Date;
    /** Une suggestion a déjà été acceptée, refusée ou attend pour cet élément. */
    decided: (ids: string[]) => boolean;
}

export type Alias = Map<string, PointItem | NowContext>;

export const SUGGEST_MAX = 3;
export const SUGGEST_DAYS = 14;
const SUGGEST_TITLE_MAX = 80;
const LISTED_MAX = 120;

export const suggestionId = (kind: Suggestion['kind'], itemId: string) =>
    createHash('sha1')
        .update(`${kind}:${itemId}`)
        .digest('base64url')
        .slice(0, 12);

export const POINT_SYSTEM = `Tu ranges le point de Jérémy : ses tâches, ses rendez-vous, ses mails et ce que sa secrétaire a gardé, chacun sous un nom court (t1, e2, m1, h1), et ce qui l'occupe en ce moment (c1). Tu ne réécris aucun fait : tu rends des noms.

Réponds UNIQUEMENT avec ce JSON, sans texte autour :
{"order":["t1","m1"],"drop":["e4"],"links":{"t3":"c1"},"suggest":[{"for":"e5","title":"Relire le dossier","date":"2026-01-31"}]}

"order" : les tâches, mails et retenus, de ce qui coûte le plus à être oublié à ce qui peut attendre.

"drop" : les facultatifs qui ne lui apprennent rien et ne lui demandent rien (routine, information sans suite). Dans le doute, garde.

"links" : ce qui relève d'un contexte du moment, par son sujet, son client ou ses personnes. Seulement si c'est clair.

"suggest" : presque toujours vide, ${SUGGEST_MAX} au plus, une par élément, jamais ce qu'une tâche de la liste couvre déjà. Deux cas :
- un travail à faire avant quelque chose : "for", "title" (un verbe, ${SUGGEST_TITLE_MAX} caractères au plus) et "date". Ses réunions se préparent rarement : ne le propose que si le titre ou un contexte montre un vrai travail avant (présentation à faire, entretien, démonstration, dossier à rendre) ;
- une tâche sans date qui mérite un jour parce qu'elle relève d'un contexte ou bloque quelqu'un : "for" et "date", sans "title".
"date" se prend dans la liste des jours, avant l'échéance ou le rendez-vous, un jour peu chargé.`;

const DAY = new Intl.DateTimeFormat('fr-FR', {
    weekday: 'short',
    timeZone: 'UTC',
});
const CLOCK = new Intl.DateTimeFormat('fr-FR', {
    dateStyle: 'full',
    timeStyle: 'short',
});

/** Maintenant, et les jours qui viennent : un LLM calcule mal « mardi ». */
export function calendarLines(now: Date): string[] {
    const today = localYmd(now);
    const days = Array.from({ length: SUGGEST_DAYS + 1 }, (_, k) => {
        const d = addDays(today, k);
        const short = DAY.format(new Date(`${d}T12:00:00Z`)).replace('.', '');
        return `${short} ${d}`;
    });
    return [
        `Nous sommes le ${CLOCK.format(now)}.`,
        `Jours : ${days.join(', ')}`,
    ];
}

const KIND = {
    task: ['t', 'tâche'],
    event: ['e', 'rendez-vous'],
    mail: ['m', 'mail'],
    held: ['h', 'retenu'],
} as const;

function line(i: PointItem, name: string): string {
    const when = i.date
        ? `${i.kind === 'event' ? '' : 'pour le '}${i.date}${
              i.time ? ` ${i.time}` : ''
          }`
        : i.kind === 'task'
        ? 'sans date'
        : '';
    const received =
        i.kind === 'mail' || i.kind === 'held'
            ? `reçu le ${localYmd(new Date(i.at))}`
            : '';
    const about = [when, received, i.urgent ? 'urgent' : '', i.info ?? '']
        .filter(Boolean)
        .join(', ');
    return `${name} ${KIND[i.kind][1]} : ${i.title}${
        about ? ` (${about})` : ''
    }`;
}

export function composeUser(input: ComposeInput): {
    text: string;
    alias: Alias;
} {
    const alias: Alias = new Map();
    const count: Record<string, number> = {};
    const name = (letter: string, x: PointItem | NowContext): string => {
        count[letter] = (count[letter] ?? 0) + 1;
        const key = `${letter}${count[letter]}`;
        alias.set(key, x);
        return key;
    };
    const contexts = input.contexts.map(
        (c) => `${name('c', c)} ${c.title}${c.note ? ` : ${c.note}` : ''}`,
    );
    const part = (title: string, keep: (i: PointItem) => boolean): string[] => {
        const lines = input.items
            .filter(keep)
            .slice(0, LISTED_MAX)
            .map((i) => line(i, name(KIND[i.kind][0], i)));
        return lines.length ? [`\n${title}`, ...lines] : [];
    };
    return {
        text: [
            ...calendarLines(input.now),
            '\nEn ce moment',
            ...(contexts.length ? contexts : ['rien de noté']),
            ...part('Obligatoires, toujours montrés', (i) => i.must),
            ...part(
                'Facultatifs, montrés sauf dans "drop"',
                (i) => !i.must && !i.linkedOnly,
            ),
            ...part(
                'Cachés, montrés seulement par "links"',
                (i) => !i.must && i.linkedOnly,
            ),
        ].join('\n'),
        alias,
    };
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const isItem = (x: PointItem | NowContext | undefined): x is PointItem =>
    x !== undefined && 'kind' in x;

function readSuggestion(
    raw: unknown,
    input: ComposeInput,
    alias: Alias,
): Suggestion | null {
    const r = (raw ?? {}) as Record<string, unknown>;
    const source = alias.get(String(r.for));
    if (!isItem(source) || input.decided(source.ids) || !isYmd(r.date))
        return null;
    const today = localYmd(input.now);
    const horizon = addDays(today, SUGGEST_DAYS);
    // Jamais après ce qu'elle prépare ; une échéance passée ne borne plus rien.
    const last =
        source.date && source.date >= today && source.date < horizon
            ? source.date
            : horizon;
    if (r.date < today || r.date > last) return null;
    // Une tâche sans date se date ; une tâche de plus ferait doublon.
    const kind =
        source.kind === 'task' && source.date === null ? 'date' : 'create';
    const title =
        kind === 'date'
            ? source.title
            : typeof r.title === 'string'
            ? clipWords(r.title, SUGGEST_TITLE_MAX)
            : '';
    if (!title) return null;
    return {
        id: suggestionId(kind, source.id),
        kind,
        source,
        title,
        date: r.date,
    };
}

/** Réponse du LLM → choix valides ; null si elle n'est pas lisible. */
export function parseChoices(
    raw: string,
    input: ComposeInput,
    alias: Alias,
): Choices | null {
    const o = extractJson(raw) as Record<string, unknown> | null;
    if (!o || typeof o !== 'object') return null;
    const items = (v: unknown): PointItem[] => [
        ...new Set(
            list(v)
                .map((k) => alias.get(String(k)))
                .filter(isItem),
        ),
    ];
    const links: Record<string, string> = {};
    if (o.links && typeof o.links === 'object')
        for (const [k, v] of Object.entries(o.links)) {
            const item = alias.get(k);
            const context = alias.get(String(v));
            if (isItem(item) && context && !isItem(context))
                links[item.id] = context.id;
        }
    const suggest = new Map<string, Suggestion>();
    for (const s of list(o.suggest)) {
        const one = readSuggestion(s, input, alias);
        if (one && !suggest.has(one.source.id) && suggest.size < SUGGEST_MAX)
            suggest.set(one.source.id, one);
    }
    return {
        order: items(o.order).map((i) => i.id),
        drop: items(o.drop)
            .filter((i) => !i.must)
            .map((i) => i.id),
        links,
        suggest: [...suggest.values()],
    };
}
