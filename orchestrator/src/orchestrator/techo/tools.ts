// Outils LLM sur les tâches Techō. Titres et notes sont personnels : le journal
// ne garde que le nom de l'outil (`PRIVATE_TOOL`, virtualTools).

import type OpenAI from 'openai';
import { addDays, isYmd, localYmd } from '../schedule/dayPlan';
import {
    createCard,
    dueText,
    fetchCard,
    fetchCards,
    formatTasksForLlm,
    isUrgent,
    updateCard,
    type TechoCard,
} from './cards';
import { completeCard, fetchDueCards, formatDueForLlm } from './client';
import {
    newTask,
    TASK_NOTE_MAX,
    TASK_TITLE_MAX,
    taskPatch,
    VAGUE_TIME,
    type TaskFields,
} from './input';

const DATE = {
    type: 'string',
    description: 'AAAA-MM-JJ, seulement si Jérémy a donné un jour.',
};
const TIME = {
    type: 'string',
    description: `HH:MM : Techō prévient à cette heure. ${VAGUE_TIME}`,
};

const tool = (
    name: string,
    description: string,
    properties: Record<string, unknown> = {},
    required: string[] = [],
): OpenAI.Chat.ChatCompletionTool => ({
    type: 'function',
    function: {
        name,
        description,
        parameters: { type: 'object', properties, required },
    },
});

export function techoTools(): OpenAI.Chat.ChatCompletionTool[] {
    return [
        tool(
            'techo_list',
            'Toutes les tâches ouvertes de Jérémy (ses post-its Techō), datées ou non, avec leur id. ' +
                "Pour « qu'est-ce que j'ai à faire », « liste mes post-its », « mes rappels », et avant de modifier ou cocher une tâche dont tu n'as pas l'id. " +
                "Énumère-les telles quelles, n'invente ni contexte ni détail absent.",
        ),
        tool(
            'techo_due',
            'Seulement les tâches Techō à rendre avant une date (PAS des rendez-vous) : ' +
                "« qu'est-ce que je dois finir cette semaine », « j'ai des choses en retard ? », ou en complément de l'agenda d'une journée. " +
                'Les tâches en retard sont toujours incluses.',
            {
                from: {
                    type: 'string',
                    description: "Début AAAA-MM-JJ (défaut aujourd'hui).",
                },
                to: {
                    type: 'string',
                    description:
                        'Fin AAAA-MM-JJ incluse (défaut from + 7 jours).',
                },
            },
        ),
        tool(
            'techo_add',
            'Ajoute une tâche ou un rappel personnel dans Techō : « rappelle-moi de… », « pense à… », « ajoute à ma liste… ». ' +
                'Avec un jour, Techō prévient Jérémy ce jour-là (à l’heure donnée, sinon le matin) puis chaque matin tant que ce n’est pas coché. ' +
                "PAS pour une durée (« dans 20 minutes » → timer_set), ni pour un rendez-vous (agenda), ni pour une tâche d'un projet de code (Yoji).",
            {
                title: {
                    type: 'string',
                    maxLength: TASK_TITLE_MAX,
                    description:
                        'Ce qu’il y a à faire, court, à l’infinitif, sans la date.',
                },
                note: {
                    type: 'string',
                    maxLength: TASK_NOTE_MAX,
                    description: 'Facultatif : les détails qu’il a donnés.',
                },
                date: DATE,
                time: TIME,
                urgent: {
                    type: 'boolean',
                    description: "true seulement s'il dit que c'est urgent.",
                },
            },
            ['title'],
        ),
        tool(
            'techo_update',
            'Modifie une tâche Techō : la décaler, la dater, la renommer, la dire urgente ou non. Donne seulement ce qui change.',
            {
                id: {
                    type: 'string',
                    description: 'id rendu par techo_list ou techo_due.',
                },
                title: { type: 'string', maxLength: TASK_TITLE_MAX },
                note: { type: 'string', maxLength: TASK_NOTE_MAX },
                date: {
                    type: 'string',
                    description: 'AAAA-MM-JJ ; "" pour retirer la date.',
                },
                time: {
                    type: 'string',
                    description: `HH:MM ; "" pour retirer l’heure. ${VAGUE_TIME}`,
                },
                urgent: { type: 'boolean' },
            },
            ['id'],
        ),
        tool(
            'techo_complete',
            "Coche (ou décoche) une tâche Techō, seulement quand Jérémy dit l'avoir faite.",
            {
                id: {
                    type: 'string',
                    description: 'id rendu par techo_list ou techo_due.',
                },
                done: {
                    type: 'boolean',
                    description: 'false = décocher (défaut true).',
                },
            },
            ['id'],
        ),
    ];
}

const describe = (c: TechoCard, today: string): string =>
    `${c.title}, ${dueText(c, today)}${isUrgent(c) ? ', urgent' : ''} (id ${
        c.id
    })`;

const cardId = (args: Record<string, unknown>): string => {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) throw new Error('id de la tâche manquant (voir techo_list)');
    return id;
};

/** Texte pour le LLM, ou null si l'outil n'est pas d'ici. */
export async function handleTechoTool(
    name: string,
    args: Record<string, unknown>,
): Promise<string | null> {
    const today = localYmd(new Date());
    try {
        switch (name) {
            case 'techo_list': {
                const r = await fetchCards('open');
                if (!r.ok) throw new Error(r.message);
                return formatTasksForLlm(r.value, today);
            }

            case 'techo_due': {
                const from = isYmd(args.from) ? args.from : today;
                const to =
                    isYmd(args.to) && args.to >= from
                        ? args.to
                        : addDays(from, 7);
                const r = await fetchDueCards({ from, to, overdue: true });
                if (!r.ok) throw new Error(r.message);
                return formatDueForLlm(r.value, today);
            }

            case 'techo_add': {
                const r = await createCard(newTask(args as TaskFields));
                if (!r.ok) throw new Error(r.message);
                return `Ajouté dans Techō : ${describe(r.value, today)}.`;
            }

            case 'techo_update': {
                const cur = await fetchCard(cardId(args));
                if (!cur.ok) throw new Error(cur.message);
                const patch = taskPatch(args as TaskFields, cur.value);
                if (Object.keys(patch).length === 0)
                    return 'Rien à modifier : la tâche est déjà ainsi.';
                const r = await updateCard(cur.value.id, patch);
                if (!r.ok) throw new Error(r.message);
                return `Modifié dans Techō : ${describe(r.value, today)}.`;
            }

            case 'techo_complete': {
                const done = args.done !== false;
                const r = await completeCard(cardId(args), done);
                if (!r.ok) throw new Error(r.message);
                return `Post-it ${done ? 'coché' : 'décoché'}${
                    r.value ? ` : ${r.value.title}` : ''
                }.`;
            }

            default:
                return null;
        }
    } catch (e) {
        return `Impossible : ${(e as Error).message}`;
    }
}
