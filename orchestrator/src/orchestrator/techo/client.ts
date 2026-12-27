// Échéances des post-its Techō, lues À LA DEMANDE (aucun poll) : agenda de
// l'app, outil LLM `techo_due`. Les rappels (jour J puis chaque jour en retard)
// sont envoyés par Techō lui-même sur POST /notify.
// Contrat : GET /v1/cards/due?from&to&overdue=true, POST /v1/cards/:id/complete {done}.

import { addDays } from '../schedule/dayPlan';

export interface TechoDueCard {
    id: string;
    title: string;
    text: string;
    tags: string[];
    list: string | null;
    dueDate: string;
    dueTime: string | null;
    state: 'open' | 'done' | 'canceled';
    overdueDays: number;
    url: string | null;
}

export type TechoResult<T> =
    | { ok: true; value: T }
    | {
          ok: false;
          /** off = non configuré ; unsupported = Techō sans échéances (404) ;
           *  missing = carte inconnue ou supprimée. */
          reason: 'off' | 'unsupported' | 'missing' | 'error';
          message: string;
      };

const TIMEOUT_MS = 5000;
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const HM = /^\d{2}:\d{2}$/;

export function techoConfig(
    env: NodeJS.ProcessEnv = process.env,
): { url: string; token: string } | null {
    const url = env.TECHO_API_URL?.trim().replace(/\/+$/, '');
    const token = env.TECHO_API_TOKEN?.trim();
    return url && token ? { url, token } : null;
}

export const str = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() ? v : null;

/** Carte de la réponse Techō → forme compacte ; null si inexploitable. */
export function parseDueCard(raw: unknown): TechoDueCard | null {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    const id = str(r.id);
    const dueDate = str(r.dueDate);
    if (!id || !dueDate || !YMD.test(dueDate)) return null;
    const dueTime = str(r.dueTime);
    const state =
        r.state === 'done' || r.state === 'canceled' ? r.state : 'open';
    return {
        id,
        title: str(r.title) ?? str(r.text)?.split('\n')[0] ?? '(sans titre)',
        text: str(r.text) ?? '',
        tags: Array.isArray(r.tags)
            ? r.tags.filter((t): t is string => typeof t === 'string')
            : [],
        list: str(r.list),
        dueDate,
        dueTime: dueTime && HM.test(dueTime) ? dueTime : null,
        state,
        overdueDays:
            typeof r.overdueDays === 'number' && r.overdueDays > 0
                ? Math.floor(r.overdueDays)
                : 0,
        url: str(r.url),
    };
}

export async function call(
    path: string,
    init: RequestInit = {},
    fetchImpl: typeof fetch = fetch,
    env: NodeJS.ProcessEnv = process.env,
): Promise<TechoResult<unknown>> {
    const cfg = techoConfig(env);
    if (!cfg)
        return {
            ok: false,
            reason: 'off',
            message: 'Techō non configuré (TECHO_API_URL, TECHO_API_TOKEN)',
        };
    try {
        const res = await fetchImpl(`${cfg.url}${path}`, {
            ...init,
            headers: {
                Authorization: `Bearer ${cfg.token}`,
                Accept: 'application/json',
                ...(init.body ? { 'Content-Type': 'application/json' } : {}),
            },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (res.status === 404 && path.startsWith('/cards/due'))
            return {
                ok: false,
                reason: 'unsupported',
                message:
                    'Techō ne gère pas encore les échéances (version à déployer)',
            };
        if (res.status === 404 && path.startsWith('/cards/'))
            return {
                ok: false,
                reason: 'missing',
                message: 'Tâche introuvable dans Techō',
            };
        if (!res.ok) {
            let msg = `HTTP ${res.status}`;
            try {
                const b = (await res.json()) as {
                    error?: { message?: string };
                };
                if (b?.error?.message) msg = `${msg} : ${b.error.message}`;
            } catch {
                /* corps illisible */
            }
            return { ok: false, reason: 'error', message: msg };
        }
        return {
            ok: true,
            value: res.status === 204 ? null : await res.json(),
        };
    } catch (e) {
        return {
            ok: false,
            reason: 'error',
            message: `Techō injoignable : ${(e as Error).message}`,
        };
    }
}

/** Cartes ouvertes à échéance dans [from, to] (+ en retard si overdue). */
export async function fetchDueCards(
    opts: { from: string; to: string; overdue?: boolean },
    fetchImpl?: typeof fetch,
    env?: NodeJS.ProcessEnv,
): Promise<TechoResult<TechoDueCard[]>> {
    const q = new URLSearchParams({
        from: opts.from,
        to: opts.to,
        overdue: opts.overdue ? 'true' : 'false',
    });
    const r = await call(`/cards/due?${q}`, {}, fetchImpl, env);
    if (!r.ok) return r;
    if (!Array.isArray(r.value))
        return {
            ok: false,
            reason: 'error',
            message: 'réponse Techō invalide',
        };
    return {
        ok: true,
        value: r.value
            .map(parseDueCard)
            .filter((c): c is TechoDueCard => c !== null),
    };
}

export async function completeCard(
    id: string,
    done: boolean,
    fetchImpl?: typeof fetch,
    env?: NodeJS.ProcessEnv,
): Promise<TechoResult<TechoDueCard | null>> {
    const r = await call(
        `/cards/${encodeURIComponent(id)}/complete`,
        { method: 'POST', body: JSON.stringify({ done }) },
        fetchImpl,
        env,
    );
    if (!r.ok) return r;
    return { ok: true, value: parseDueCard(r.value) };
}

/** Texte de l'outil LLM : une ligne par carte, retard explicite. */
export function formatDueForLlm(cards: TechoDueCard[], today: string): string {
    if (cards.length === 0) return 'Aucune échéance Techō sur cette période.';
    const lines = cards.map((c) => {
        const when =
            c.overdueDays > 0
                ? `en retard de ${c.overdueDays} jour${
                      c.overdueDays > 1 ? 's' : ''
                  } (échéance ${c.dueDate})`
                : c.dueDate === today
                ? `aujourd'hui${c.dueTime ? ` à ${c.dueTime}` : ''}`
                : c.dueDate === addDays(today, 1)
                ? `demain${c.dueTime ? ` à ${c.dueTime}` : ''}`
                : `${c.dueDate}${c.dueTime ? ` à ${c.dueTime}` : ''}`;
        const done = c.state !== 'open' ? ' [fait]' : '';
        return `- ${c.title} : ${when}${done} (id ${c.id})`;
    });
    return `Échéances des post-its Techō (pas des rendez-vous) :\n${lines.join(
        '\n',
    )}`;
}
