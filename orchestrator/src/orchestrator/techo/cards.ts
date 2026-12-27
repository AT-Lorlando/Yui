// Tâches Techō (post-its du mur et des listes) : lecture complète et
// écritures. Les échéances seules restent dans `client.ts` (`/cards/due`).

import { addDays, daysBetween, isYmd } from '../schedule/dayPlan';
import { call, str, techoConfig, type TechoResult } from './client';

export interface TechoCard {
    id: string;
    title: string;
    body: string;
    tags: string[];
    /** Slug de la liste ; null = le mur. */
    list: string | null;
    dueDate: string | null;
    dueTime: string | null;
    state: 'open' | 'done' | 'canceled';
    doneAt: number | null;
    createdAt: number;
}

export interface TechoCardInput {
    title: string;
    body?: string;
    tags?: string[];
    dueDate?: string | null;
    dueTime?: string | null;
    /** Rejouer la même création rend la carte ouverte qui la porte déjà. */
    originRef?: string;
}

export type TechoCardPatch = Partial<Omit<TechoCardInput, 'originRef'>>;

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const URGENT = 'urgent';

function epoch(v: unknown): number | null {
    const n = typeof v === 'string' ? Date.parse(v) : NaN;
    return Number.isFinite(n) ? n : null;
}

/** Carte de l'API → forme compacte ; null si inexploitable. */
export function parseCard(raw: unknown): TechoCard | null {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    const id = str(r.id);
    const title = str(r.title);
    if (!id || !title) return null;
    const dueDate = isYmd(r.dueDate) ? r.dueDate : null;
    const dueTime = str(r.dueTime);
    return {
        id,
        title,
        body: str(r.body) ?? '',
        tags: Array.isArray(r.tags)
            ? r.tags.filter((t): t is string => typeof t === 'string')
            : [],
        list: str(r.list),
        dueDate,
        dueTime: dueDate && dueTime && HM.test(dueTime) ? dueTime : null,
        state: r.state === 'done' || r.state === 'canceled' ? r.state : 'open',
        doneAt: epoch(r.doneAt),
        createdAt: epoch(r.createdAt) ?? 0,
    };
}

export const isUrgent = (c: Pick<TechoCard, 'tags'>): boolean =>
    c.tags.some((t) => t.trim().toLowerCase() === URGENT);

/** Étiquettes avec ou sans l'urgence, les autres gardées. */
export function withUrgent(tags: string[], urgent: boolean): string[] {
    const rest = tags.filter((t) => !isUrgent({ tags: [t] }));
    return urgent ? [...rest, URGENT] : rest;
}

/** Une liste (courses…) n'est pas une pile de tâches : hors du mur, seule une
 *  carte datée ou urgente en est une. */
export const isTask = (c: TechoCard): boolean =>
    c.list === null || c.dueDate !== null || isUrgent(c);

/** Racine web de Techō (`…/api/v1` ou `…/v1` retirés) ; null si non configuré. */
export function techoWebUrl(
    env: NodeJS.ProcessEnv = process.env,
): string | null {
    const cfg = techoConfig(env);
    return cfg ? `${cfg.url.replace(/(\/api)?\/v\d+$/, '')}/` : null;
}

export function techoCardUrl(
    id: string,
    env: NodeJS.ProcessEnv = process.env,
): string | null {
    const root = techoWebUrl(env);
    return root && `${root}c/${encodeURIComponent(id)}`;
}

const invalid: TechoResult<never> = {
    ok: false,
    reason: 'error',
    message: 'réponse Techō invalide',
};

/**
 * Cartes du mur et des listes actives. Tout ou rien : une seule liste
 * illisible et ses tâches passeraient pour faites ou supprimées.
 */
export async function fetchCards(
    state: 'open' | 'all',
    fetchImpl?: typeof fetch,
    env?: NodeJS.ProcessEnv,
): Promise<TechoResult<TechoCard[]>> {
    const lists = await call('/lists', {}, fetchImpl, env);
    if (!lists.ok) return lists;
    if (!Array.isArray(lists.value)) return invalid;
    const slugs = lists.value
        .map((l) => str((l as Record<string, unknown> | null)?.slug))
        .filter((s): s is string => s !== null);
    const parts = await Promise.all(
        ['wall', ...slugs].map((list) =>
            call(
                `/cards?${new URLSearchParams({ list, state })}`,
                {},
                fetchImpl,
                env,
            ),
        ),
    );
    const out: TechoCard[] = [];
    for (const p of parts) {
        if (!p.ok) return p;
        if (!Array.isArray(p.value)) return invalid;
        for (const raw of p.value) {
            const c = parseCard(raw);
            if (c) out.push(c);
        }
    }
    return { ok: true, value: out };
}

async function one(
    path: string,
    init: RequestInit,
    fetchImpl?: typeof fetch,
    env?: NodeJS.ProcessEnv,
): Promise<TechoResult<TechoCard>> {
    const r = await call(path, init, fetchImpl, env);
    if (!r.ok) return r;
    const card = parseCard(r.value);
    return card ? { ok: true, value: card } : invalid;
}

const cardPath = (id: string) => `/cards/${encodeURIComponent(id)}`;

export const fetchCard = (
    id: string,
    fetchImpl?: typeof fetch,
    env?: NodeJS.ProcessEnv,
): Promise<TechoResult<TechoCard>> => one(cardPath(id), {}, fetchImpl, env);

export const createCard = (
    input: TechoCardInput,
    fetchImpl?: typeof fetch,
    env?: NodeJS.ProcessEnv,
): Promise<TechoResult<TechoCard>> =>
    one(
        '/cards',
        { method: 'POST', body: JSON.stringify(input) },
        fetchImpl,
        env,
    );

export const updateCard = (
    id: string,
    patch: TechoCardPatch,
    fetchImpl?: typeof fetch,
    env?: NodeJS.ProcessEnv,
): Promise<TechoResult<TechoCard>> =>
    one(
        cardPath(id),
        { method: 'PATCH', body: JSON.stringify(patch) },
        fetchImpl,
        env,
    );

/** Définitif : Techō n'a pas de corbeille. */
export async function deleteCard(
    id: string,
    fetchImpl?: typeof fetch,
    env?: NodeJS.ProcessEnv,
): Promise<TechoResult<null>> {
    const r = await call(cardPath(id), { method: 'DELETE' }, fetchImpl, env);
    return r.ok ? { ok: true, value: null } : r;
}

/** En retard, urgentes, datées, puis sans date (la plus récente d'abord). */
export function sortTasks(cards: TechoCard[], today: string): TechoCard[] {
    const rank = (c: TechoCard): number =>
        c.dueDate !== null && c.dueDate < today
            ? 0
            : isUrgent(c)
            ? 1
            : c.dueDate !== null
            ? 2
            : 3;
    // Sans heure = toute la journée : après les heures fixes du même jour.
    const due = (c: TechoCard) =>
        c.dueDate === null ? '' : `${c.dueDate} ${c.dueTime ?? '24:00'}`;
    return [...cards].sort(
        (a, b) =>
            rank(a) - rank(b) ||
            due(a).localeCompare(due(b)) ||
            b.createdAt - a.createdAt,
    );
}

/** Échéance en clair pour le LLM (dates ISO au-delà de demain). */
export function dueText(
    c: Pick<TechoCard, 'dueDate' | 'dueTime'>,
    today: string,
): string {
    if (c.dueDate === null) return 'sans date';
    const late = daysBetween(c.dueDate, today);
    if (late > 0)
        return `en retard de ${late} jour${late > 1 ? 's' : ''} (échéance ${
            c.dueDate
        })`;
    const day =
        c.dueDate === today
            ? "aujourd'hui"
            : c.dueDate === addDays(today, 1)
            ? 'demain'
            : c.dueDate;
    return `${day}${c.dueTime ? ` à ${c.dueTime}` : ''}`;
}

/** Une tâche pour le LLM : titre, liste, échéance, urgence. */
export const taskLine = (c: TechoCard, today: string): string =>
    `${c.title}${c.list ? ` [liste ${c.list}]` : ''} : ${dueText(c, today)}${
        isUrgent(c) ? ', urgent' : ''
    }`;

/** Texte de l'outil `techo_list` : une ligne par tâche, avec son id. */
export function formatTasksForLlm(cards: TechoCard[], today: string): string {
    if (cards.length === 0) return 'Aucune tâche ouverte dans Techō.';
    return sortTasks(cards, today)
        .map((c) => `- ${taskLine(c, today)} (id ${c.id})`)
        .join('\n');
}
