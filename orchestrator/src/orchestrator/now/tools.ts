// Outils LLM de « En ce moment ». Leurs arguments ne sont jamais journalisés.

import type OpenAI from 'openai';
import { fold } from '../calendarSources/rename';
import { NOW_NOTE_MAX, NOW_TITLE_MAX } from './model';
import { listNow, removeNow, saveNow } from './store';

export function nowTools(): OpenAI.Chat.ChatCompletionTool[] {
    return [
        {
            type: 'function',
            function: {
                name: 'now_add',
                description:
                    "Note ce qui occupe Jérémy en ce moment (une mission qui démarre, un déménagement, des travaux…) : « retiens qu'en ce moment… », « jusqu'à fin février je suis sur… ». " +
                    'Un même titre remplace la note existante. PAS pour une préférence durable (memory_save), ni pour une chose à faire (techo_add).',
                parameters: {
                    type: 'object',
                    properties: {
                        title: {
                            type: 'string',
                            maxLength: NOW_TITLE_MAX,
                            description: 'Le sujet, en quelques mots.',
                        },
                        note: {
                            type: 'string',
                            maxLength: NOW_NOTE_MAX,
                            description:
                                "Facultatif : ce qu'il a précisé (rythme, interlocuteurs, enjeu).",
                        },
                        until: {
                            type: 'string',
                            description:
                                'Facultatif : dernier jour concerné, AAAA-MM-JJ, seulement s’il a donné une fin.',
                        },
                    },
                    required: ['title'],
                },
            },
        },
        {
            type: 'function',
            function: {
                name: 'now_list',
                description:
                    'Liste « En ce moment » avec les id (la même liste est déjà dans ton contexte, sans les id).',
                parameters: { type: 'object', properties: {} },
            },
        },
        {
            type: 'function',
            function: {
                name: 'now_remove',
                description:
                    "Retire un sujet de « En ce moment » quand Jérémy dit que c'est fini. id = celui de now_list, ou le titre exact.",
                parameters: {
                    type: 'object',
                    properties: { id: { type: 'string' } },
                    required: ['id'],
                },
            },
        },
    ];
}

/** Texte pour le LLM, ou null si l'outil n'est pas d'ici. */
export function handleNowTool(
    name: string,
    args: Record<string, unknown>,
): string | null {
    try {
        switch (name) {
            case 'now_add':
                return `Noté : ${saveNow(args).title}.`;
            case 'now_list': {
                const list = listNow();
                if (list.length === 0) return '« En ce moment » est vide.';
                return list
                    .map(
                        (c) =>
                            `- [${c.id}] ${c.title}${
                                c.until ? ` (jusqu'au ${c.until})` : ''
                            }${c.note ? ` : ${c.note}` : ''}`,
                    )
                    .join('\n');
            }
            case 'now_remove': {
                const asked = String(args.id ?? '').trim();
                const hit = listNow().find(
                    (c) => c.id === asked || fold(c.title) === fold(asked),
                );
                if (!hit || !removeNow(hit.id))
                    return 'Introuvable dans « En ce moment » (voir now_list).';
                return `Retiré : ${hit.title}.`;
            }
            default:
                return null;
        }
    } catch (e) {
        return `Impossible : ${(e as Error).message}`;
    }
}
