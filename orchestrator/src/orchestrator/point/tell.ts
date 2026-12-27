// « J'ai fait…, je vais faire… » → opérations sur les tâches et les mails du
// point. Le LLM nomme les éléments par un nom court ; tout est validé ici.

import { extractJson } from '../agendaSecretary';
import { localYmd } from '../schedule/dayPlan';
import {
    sortTasks,
    taskLine,
    type TechoCard,
    type TechoCardInput,
    type TechoCardPatch,
} from '../techo/cards';
import {
    newTask,
    taskPatch,
    VAGUE_TIME,
    type TaskFields,
} from '../techo/input';
import { clipWords } from '../text';
import { calendarLines } from './compose';
import type { PointItem } from './model';

export interface TellInput {
    text: string;
    cards: TechoCard[];
    /** Mails et retenus du point. */
    items: PointItem[];
    now: Date;
}

export type Op =
    | { do: 'done'; card: TechoCard }
    | { do: 'add'; input: TechoCardInput }
    | { do: 'change'; card: TechoCard; patch: TechoCardPatch }
    | { do: 'handled'; item: PointItem };

export interface Understood {
    ops: Op[];
    /** Opérations invalides, à dire telles quelles. */
    refused: string[];
    question: string | null;
}

type Target = { card: TechoCard } | { item: PointItem };
export type TellAlias = Map<string, Target>;

const titleOf = (t: Target): string =>
    'card' in t ? t.card.title : t.item.title;

const OPS_MAX = 10;
const LISTED_MAX = 150;
const QUESTION_MAX = 200;

export const TELL_SYSTEM = `Jérémy te dit, à l'écrit ou en dictée (parfois mal transcrite), ce qu'il a fait ou va faire. Tu mets sa liste à jour, sans rien ajouter qu'il n'ait dit.

Réponds UNIQUEMENT avec ce JSON, sans texte autour :
{"ops":[{"do":"done","id":"t1"},{"do":"add","title":"Rappeler le garage","date":"2026-01-31","time":"14:00"},{"do":"change","id":"t2","date":"2026-02-02"}],"question":null}

"done" : la tâche (t1) est faite, ou le mail (m1) est traité.
"add" : une chose à faire qui n'est pas dans la liste. "title" commence par un verbe à l'infinitif, sans la date. "date", "time" (HH:MM) et "urgent" (true) seulement s'il les donne.
"change" : une tâche de la liste à décaler, dater, renommer ("title") ou dire urgente ou non. Seulement ce qui change ; null retire la date ou l'heure.
${VAGUE_TIME}

S'il parle d'une chose de la liste, cherche-la d'abord : ne la crée pas une deuxième fois. S'il a fait une chose qui n'y est pas, il n'y a rien à changer.

"question" : null, sauf si une partie de sa phrase reste sans suite : deux éléments possibles, tâche introuvable, ou demande hors de portée (une tâche se supprime dans Techō, un rendez-vous se change dans son agenda). Alors une phrase courte, en le tutoyant, qui dit quoi préciser ou où le faire : il devra redire sa phrase, pas te répondre oui. Jamais de nom court (t1).`;

export function tellUser(input: TellInput): { text: string; alias: TellAlias } {
    const alias: TellAlias = new Map();
    const today = localYmd(input.now);
    const open = input.cards.filter((c) => c.state === 'open');
    const tasks = sortTasks(open, today)
        .slice(0, LISTED_MAX)
        .map((card, k) => {
            alias.set(`t${k + 1}`, { card });
            return `t${k + 1} ${taskLine(card, today)}`;
        });
    const mails = input.items.map((item, k) => {
        alias.set(`m${k + 1}`, { item });
        return `m${k + 1} ${item.title}${item.info ? ` (${item.info})` : ''}`;
    });
    return {
        text: [
            ...calendarLines(input.now),
            '\nSes tâches',
            ...(tasks.length ? tasks : ['aucune']),
            ...(mails.length ? ['\nSes mails', ...mails] : []),
            `\nIl dit : « ${input.text.replace(/\s+/g, ' ').trim()} »`,
        ].join('\n'),
        alias,
    };
}

/** Réponse du LLM → opérations valides ; null si elle n'est pas lisible. */
export function parseOps(
    raw: string,
    alias: TellAlias,
    now: Date,
): Understood | null {
    const o = extractJson(raw) as Record<string, unknown> | null;
    if (!o || typeof o !== 'object') return null;
    const ops: Op[] = [];
    const refused: string[] = [];
    const ticked = new Set<Target>();
    const attempt = (title: string, make: () => Op) => {
        try {
            ops.push(make());
        } catch (e) {
            refused.push(`${title} : ${(e as Error).message}`);
        }
    };
    const list = Array.isArray(o.ops) ? o.ops.slice(0, OPS_MAX) : [];
    for (const entry of list) {
        const r = (entry ?? {}) as TaskFields & { do?: unknown; id?: unknown };
        const target = alias.get(String(r.id));
        if (r.do === 'add') {
            const title = typeof r.title === 'string' && r.title.trim();
            attempt(title || 'Nouvelle tâche', () => ({
                do: 'add',
                input: newTask(r, now),
            }));
        } else if (r.do === 'done' && target && !ticked.has(target)) {
            ticked.add(target);
            ops.push(
                'card' in target
                    ? { do: 'done', card: target.card }
                    : { do: 'handled', item: target.item },
            );
        } else if (r.do === 'change' && target && 'card' in target) {
            const { card } = target;
            attempt(card.title, () => {
                const patch = taskPatch(r, card, now);
                if (!Object.keys(patch).length)
                    throw new Error('rien à changer');
                return { do: 'change', card, patch };
            });
        }
    }
    const question =
        typeof o.question === 'string'
            ? clipWords(
                  o.question.replace(/\b[tm]\d+\b/g, (name) => {
                      const target = alias.get(name);
                      return target ? `« ${titleOf(target)} »` : name;
                  }),
                  QUESTION_MAX,
              )
            : '';
    return {
        ops,
        refused,
        question:
            question ||
            (ops.length || refused.length
                ? null
                : "Je n'ai pas trouvé quoi changer dans tes tâches."),
    };
}
