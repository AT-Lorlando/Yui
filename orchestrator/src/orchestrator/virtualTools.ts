import OpenAI from 'openai';
import Logger from '../logger';
import {
    saveMemory,
    deleteMemory,
    readNamespace,
    listNamespaces,
} from './memory';
import { searchStoriesWithLLM } from './storyArchive';
import {
    addAutomation,
    loadAutomations,
    deleteAutomation,
    toggleAutomation,
    type OutputChannel,
} from './automations';
import { listScenes } from './scenes';
import { handleNowTool, nowTools } from './now/tools';
import { addDays, localYmd } from './schedule/dayPlan';
import { completeCard, fetchDueCards, formatDueForLlm } from './techo/client';
import { readAllDeviceStates } from './deviceConditions';
import { sendNotification, speakText } from './notify';

export interface ToolCallResult {
    id: string;
    content: string;
}

/** Runs a scene by id. Returns success/error. */
export type SceneRunner = (
    id: string,
) => Promise<{ success: boolean; error?: string }>;

// Scopes reconnus par le moteur de point (proactive/brief) — une valeur
// hors de cette liste n'est jamais transmise telle quelle : le tool retombe
// silencieusement sur le défaut (depuis le dernier point) plutôt que d'échouer.
const BRIEF_SCOPES = ['since-last', 'today', 'pending'] as const;
type BriefScope = (typeof BRIEF_SCOPES)[number];

function parseBriefScope(value: unknown): BriefScope | undefined {
    return typeof value === 'string' &&
        (BRIEF_SCOPES as readonly string[]).includes(value)
        ? (value as BriefScope)
        : undefined;
}

// Câblé par main.ts une fois le moteur proactif initialisé — reste `null`
// tant que la proactivité n'est pas encore montée (démarrage, tests).
let secretaryBriefProvider: ((scope?: string) => Promise<string>) | null = null;

export function setSecretaryBriefProvider(
    fn: (scope?: string) => Promise<string>,
): void {
    secretaryBriefProvider = fn;
}

// Attentes « j'attends un truc, ping-moi » (watch_for) — câblé par main.ts
// sur le moteur proactif ; `null` tant qu'il n'est pas monté.
export interface WatchForInput {
    what: string;
    keywords: string[];
    source?: string;
    days: number;
}

let watchProvider: ((input: WatchForInput) => Promise<string>) | null = null;

export function setWatchProvider(
    fn: (input: WatchForInput) => Promise<string>,
): void {
    watchProvider = fn;
}

export const WATCH_TEXT_MIN = 5;
export const WATCH_TEXT_MAX = 300;
export const WATCH_KEYWORDS_MIN = 1;
export const WATCH_KEYWORDS_MAX = 5;
export const WATCH_DAYS_MIN = 1;
export const WATCH_DAYS_MAX = 60;
export const WATCH_DAYS_DEFAULT = 7;
export const WATCH_SOURCES = ['mail', 'deliveries', 'calendar', 'yoji'];

/** Durée d'une attente bornée à 1–60 jours (entier), 7 par défaut. Pur. */
export function watchDays(value: unknown): number {
    const n = typeof value === 'string' ? Number(value) : value;
    if (typeof n !== 'number' || !Number.isFinite(n)) {
        return WATCH_DAYS_DEFAULT;
    }
    return Math.min(WATCH_DAYS_MAX, Math.max(WATCH_DAYS_MIN, Math.round(n)));
}

/** Valide les arguments de `watch_for` : l'entrée bornée, ou un message
 *  d'erreur lisible pour le LLM. Pur. */
export function parseWatchFor(
    args: Record<string, unknown>,
): WatchForInput | string {
    const what = typeof args.what === 'string' ? args.what.trim() : '';
    if (what.length < WATCH_TEXT_MIN || what.length > WATCH_TEXT_MAX) {
        return `Ce qui est attendu (what) doit faire entre ${WATCH_TEXT_MIN} et ${WATCH_TEXT_MAX} caractères.`;
    }
    const keywords = Array.isArray(args.keywords)
        ? args.keywords
              .filter((k): k is string => typeof k === 'string')
              .map((k) => k.trim())
              .filter(Boolean)
        : [];
    if (
        keywords.length < WATCH_KEYWORDS_MIN ||
        keywords.length > WATCH_KEYWORDS_MAX
    ) {
        return `Il faut entre ${WATCH_KEYWORDS_MIN} et ${WATCH_KEYWORDS_MAX} mots-clés (keywords) précis.`;
    }
    let source: string | undefined;
    if (
        args.source !== undefined &&
        args.source !== null &&
        args.source !== ''
    ) {
        const s = typeof args.source === 'string' ? args.source.trim() : '';
        const ok =
            WATCH_SOURCES.includes(s) ||
            (s.startsWith('external:') && s.length > 'external:'.length);
        if (!ok) {
            return `Source inconnue : ${String(
                args.source,
            )} (mail, deliveries, calendar, yoji ou external:<app>).`;
        }
        source = s;
    }
    return {
        what,
        keywords,
        ...(source ? { source } : {}),
        days: watchDays(args.days),
    };
}

export function getVirtualTools(): OpenAI.Chat.ChatCompletionTool[] {
    return [
        {
            type: 'function',
            function: {
                name: 'memory_save',
                description:
                    'Sauvegarder un fait en mémoire persistante (par namespace/catégorie)',
                parameters: {
                    type: 'object',
                    properties: {
                        namespace: {
                            type: 'string',
                            description:
                                'Catégorie (ex: personnel, musique, recettes, notes)',
                        },
                        key: {
                            type: 'string',
                            description: 'Nom/clé du fait',
                        },
                        value: {
                            type: 'string',
                            description: 'Valeur à retenir',
                        },
                        priority: {
                            type: 'string',
                            enum: ['always', 'on-demand'],
                            description:
                                'always = injecté dans chaque prompt (petit et fréquent), on-demand = disponible sur demande (volumineux ou rare)',
                        },
                    },
                    required: ['namespace', 'key', 'value'],
                },
            },
        },
        {
            type: 'function',
            function: {
                name: 'memory_delete',
                description: 'Supprimer un fait de la mémoire',
                parameters: {
                    type: 'object',
                    properties: {
                        namespace: { type: 'string' },
                        key: { type: 'string' },
                    },
                    required: ['namespace', 'key'],
                },
            },
        },
        {
            type: 'function',
            function: {
                name: 'memory_read',
                description:
                    "Lire le contenu d'un namespace mémoire (pour les namespaces on-demand)",
                parameters: {
                    type: 'object',
                    properties: {
                        namespace: { type: 'string' },
                    },
                    required: ['namespace'],
                },
            },
        },
        {
            type: 'function',
            function: {
                name: 'memory_list',
                description:
                    'Lister tous les namespaces mémoire disponibles avec leur taille',
                parameters: { type: 'object', properties: {} },
            },
        },
        {
            type: 'function',
            function: {
                name: 'search_stories',
                description:
                    'Recherche sémantique dans les discussions passées. Utilise cet outil quand Jérémy fait référence à une conversation précédente ("tu te souviens quand...", "la dernière fois qu\'on a parlé de..."). Retourne le transcript complet des discussions les plus pertinentes.',
                parameters: {
                    type: 'object',
                    properties: {
                        query: {
                            type: 'string',
                            description:
                                'Description en langage naturel de ce que tu cherches (ex: "quand j\'ai demandé d\'envoyer un email", "la discussion sur la météo d\'hier")',
                        },
                    },
                    required: ['query'],
                },
            },
        },
        {
            type: 'function',
            function: {
                name: 'automation_add',
                description:
                    'Créer une automation — scène directe ou prompt LLM, déclenchée par cron (récurrent) ou délai (one-shot)',
                parameters: {
                    type: 'object',
                    properties: {
                        name: {
                            type: 'string',
                            description: 'Nom lisible',
                        },
                        trigger_type: {
                            type: 'string',
                            enum: ['cron', 'delay'],
                            description:
                                'cron = récurrent (ex: "0 8 * * 1-5"), delay = one-shot dans X minutes',
                        },
                        cron_expr: {
                            type: 'string',
                            description:
                                'Expression cron (requis si trigger_type = cron). Ex: "30 8 * * 1-5" = lun-ven 8h30',
                        },
                        delay_minutes: {
                            type: 'number',
                            description:
                                'Délai en minutes (requis si trigger_type = delay). Ex: 20 = dans 20 minutes',
                        },
                        action_type: {
                            type: 'string',
                            enum: ['scene', 'prompt'],
                            description:
                                'scene = déclenche une scène directement (sans LLM), prompt = envoie un ordre au LLM',
                        },
                        scene_id: {
                            type: 'string',
                            description:
                                'Id de la scène (requis si action_type = scene)',
                        },
                        prompt_text: {
                            type: 'string',
                            description:
                                'Ordre à envoyer à Yui (requis si action_type = prompt)',
                        },
                        prompt_output: {
                            type: 'string',
                            enum: ['cast', 'notify', 'none'],
                            description:
                                'Canal de sortie pour la réponse LLM (défaut: cast)',
                        },
                        notify: {
                            type: 'string',
                            description:
                                'Message TTS dit par Yui après exécution (uniquement pour action_type = scene). Absent = silence.',
                        },
                    },
                    required: ['name', 'trigger_type', 'action_type'],
                },
            },
        },
        {
            type: 'function',
            function: {
                name: 'automation_list',
                description: 'Lister toutes les automations',
                parameters: { type: 'object', properties: {} },
            },
        },
        {
            type: 'function',
            function: {
                name: 'automation_delete',
                description: 'Supprimer une automation par son id',
                parameters: {
                    type: 'object',
                    properties: { id: { type: 'string' } },
                    required: ['id'],
                },
            },
        },
        {
            type: 'function',
            function: {
                name: 'automation_toggle',
                description:
                    'Activer ou désactiver une automation sans la supprimer',
                parameters: {
                    type: 'object',
                    properties: { id: { type: 'string' } },
                    required: ['id'],
                },
            },
        },
        {
            type: 'function',
            function: {
                name: 'speak_aloud',
                description:
                    "Fait une annonce à voix haute sur l'enceinte de l'appartement (Google Home du salon), " +
                    'indépendamment de ta réponse. À utiliser seulement quand Jérémy le demande ' +
                    '("dis à voix haute…", "annonce…", "préviens tout le monde que…") ou pour ' +
                    "alerter quelqu'un qui est à l'appartement alors que lui n'y est pas. " +
                    "Une réponse normale est déjà lue quand l'ordre vient de la voix : ne pas doubler. " +
                    'Phrase courte, orale, sans markdown.',
                parameters: {
                    type: 'object',
                    properties: {
                        text: {
                            type: 'string',
                            description: 'Phrase à prononcer',
                        },
                    },
                    required: ['text'],
                },
            },
        },
        {
            type: 'function',
            function: {
                name: 'notify_user',
                description:
                    'Envoie une notification push sur le téléphone de Jérémy. ' +
                    "À utiliser quand il demande explicitement d'être notifié/prévenu " +
                    '("envoie-moi une notif", "préviens-moi sur mon téléphone"), ou pour ' +
                    "lui transmettre une information importante quand il n'est pas à " +
                    "l'appartement (la voix ne le joindra pas). " +
                    'Message court et direct — pas de markdown.',
                parameters: {
                    type: 'object',
                    properties: {
                        message: {
                            type: 'string',
                            description: 'Contenu de la notification',
                        },
                    },
                    required: ['message'],
                },
            },
        },
        {
            type: 'function',
            function: {
                name: 'house_off',
                description:
                    "Éteint TOUT en une seule commande : toutes les lumières (Hue + Govee), la TV, le Chromecast, la musique Spotify, et l'ampli Marantz. " +
                    'À utiliser quand Jérémy dit "éteins tout", "tout off", "j\'éteins" sans précision. ' +
                    "Idempotent — sûr d'appeler même si certains appareils sont déjà éteints.",
                parameters: { type: 'object', properties: {} },
            },
        },
        {
            type: 'function',
            function: {
                name: 'scene_list',
                description:
                    'Lister toutes les scènes disponibles (intégrées et personnalisées)',
                parameters: { type: 'object', properties: {} },
            },
        },
        {
            type: 'function',
            function: {
                name: 'scene_trigger',
                description:
                    'Déclencher une scène (ambiance pré-définie combinant lumières, musique, etc.) par son nom ou son id. ' +
                    "IMPORTANT : n'utilise scene_trigger QUE pour des ambiances génériques explicitement nommées par l'utilisateur " +
                    '(ex: "lance la scène cinéma", "ambiance forêt"). ' +
                    'Pour lancer un film/anime/série spécifique (ex: "lance Re:Zero", "lance Breaking Bad"), ' +
                    'utilise toujours les tools cast_netflix/cast_crunchyroll/cast_disney/cast_prime ' +
                    'en passant le titre dans `title`, JAMAIS scene_trigger.',
                parameters: {
                    type: 'object',
                    properties: {
                        id: {
                            type: 'string',
                            description:
                                'Id ou nom d\'une scène existante (vue via scene_list). La résolution essaie d\'abord l\'id exact, puis le nom. Ex: "lofi", "Forêt", "cinéma"',
                        },
                    },
                    required: ['id'],
                },
            },
        },
        {
            type: 'function',
            function: {
                name: 'secretary_brief',
                description:
                    'Fait le point avec la secrétaire : un résumé PARLÉ de ce qui est arrivé ' +
                    '(mails importants, agenda, alertes). À appeler quand Jérémy demande « fais le point », ' +
                    '« quoi de neuf ». PAS pour lister ses post-its ni ses tâches : « liste mes post-its », ' +
                    "« qu'est-ce que j'ai à faire » → list_postits (liste exacte). " +
                    'scope : today (agenda du jour), pending (ce qui attend une action), ' +
                    'défaut = depuis le dernier point. Réponds avec ce texte tel quel.',
                parameters: {
                    type: 'object',
                    properties: {
                        scope: {
                            type: 'string',
                            enum: ['since-last', 'today', 'pending'],
                            description:
                                'today = agenda du jour, pending = ce qui attend une action. Omis = depuis le dernier point.',
                        },
                    },
                },
            },
        },
        {
            type: 'function',
            function: {
                name: 'techo_due',
                description:
                    'Échéances des post-its Techō (choses à faire avant une date, PAS des rendez-vous). ' +
                    "À appeler pour « qu'est-ce que je dois rendre / finir cette semaine », « j'ai des choses en retard ? », " +
                    "ou en complément de l'agenda quand on parle d'une journée. from/to en AAAA-MM-JJ (défaut : aujourd'hui → +7 jours) ; " +
                    "les post-its en retard sont toujours inclus. Chaque ligne porte l'id pour techo_complete.",
                parameters: {
                    type: 'object',
                    properties: {
                        from: {
                            type: 'string',
                            description:
                                "Début AAAA-MM-JJ (défaut aujourd'hui).",
                        },
                        to: {
                            type: 'string',
                            description:
                                'Fin AAAA-MM-JJ incluse (défaut from + 7 jours).',
                        },
                    },
                },
            },
        },
        {
            type: 'function',
            function: {
                name: 'techo_complete',
                description:
                    "Coche (ou décoche) un post-it Techō à échéance, seulement quand Jérémy dit l'avoir fait. id = celui rendu par techo_due.",
                parameters: {
                    type: 'object',
                    properties: {
                        id: { type: 'string' },
                        done: {
                            type: 'boolean',
                            description: 'false = décocher (défaut true).',
                        },
                    },
                    required: ['id'],
                },
            },
        },
        {
            type: 'function',
            function: {
                name: 'watch_for',
                description:
                    "Pose une attente : Jérémy attend quelque chose (un mail, une réponse, un colis, un événement) et veut être prévenu dès que ça arrive. what = ce qu'il attend, en une phrase ; keywords = 1 à 5 mots précis qu'on retrouvera dans l'événement (noms propres, numéro, sujet) ; source facultative : mail, deliveries, calendar, yoji ou external:<app> ; days = durée (défaut 7). Pour un mail, la lecture IA du courrier guette aussi.",
                parameters: {
                    type: 'object',
                    properties: {
                        what: {
                            type: 'string',
                            minLength: WATCH_TEXT_MIN,
                            maxLength: WATCH_TEXT_MAX,
                            description:
                                'Ce qui est attendu, en une phrase (ex. « Réponse de Michel sur le devis »).',
                        },
                        keywords: {
                            type: 'array',
                            items: { type: 'string' },
                            minItems: WATCH_KEYWORDS_MIN,
                            maxItems: WATCH_KEYWORDS_MAX,
                            description:
                                "1 à 5 mots précis qu'on retrouvera dans l'événement (noms propres, numéro, sujet).",
                        },
                        source: {
                            type: 'string',
                            description:
                                'Facultatif : mail, deliveries, calendar, yoji ou external:<app>. Omis = toutes sources (le courrier guette aussi).',
                        },
                        days: {
                            type: 'integer',
                            minimum: WATCH_DAYS_MIN,
                            maximum: WATCH_DAYS_MAX,
                            description:
                                "Durée de l'attente en jours (défaut 7).",
                        },
                    },
                    required: ['what', 'keywords'],
                },
            },
        },
        ...nowTools(),
    ];
}

/** Outils dont les arguments sont personnels : le journal n'en garde que le nom. */
const PRIVATE_TOOL = /^now_/;

/**
 * Handles virtual (in-process) tool calls.
 * Returns null if the tool name is not virtual — caller should route to MCP.
 */
export async function handleVirtualTool(
    toolCall: OpenAI.Chat.ChatCompletionMessageToolCall,
    sceneRunner?: SceneRunner,
    outputChannel: OutputChannel = 'cast',
    callTool?: (
        name: string,
        args: Record<string, unknown>,
    ) => Promise<unknown>,
): Promise<ToolCallResult | null> {
    const name = toolCall.function.name;
    const args = JSON.parse(toolCall.function.arguments || '{}');

    Logger.debug(
        `Virtual tool: ${name}(${
            PRIVATE_TOOL.test(name) ? '…' : JSON.stringify(args)
        })`,
    );

    const own = handleNowTool(name, args);
    if (own !== null) return { id: toolCall.id, content: own };

    switch (name) {
        // Snapshot des états device pour l'app (éditeur de conditions).
        // Jamais exposé au LLM (absent de getVirtualTools).
        case '_device_states': {
            if (!callTool) return { id: toolCall.id, content: '{}' };
            const states = await readAllDeviceStates(callTool);
            return { id: toolCall.id, content: JSON.stringify(states) };
        }

        case 'memory_save':
            saveMemory(args.namespace, args.key, args.value, args.priority);
            return {
                id: toolCall.id,
                content: `Mémorisé : [${args.namespace}] ${args.key} = ${args.value}`,
            };

        case 'memory_delete':
            deleteMemory(args.namespace, args.key);
            return {
                id: toolCall.id,
                content: `Oublié : [${args.namespace}] ${args.key}`,
            };

        case 'memory_read':
            return { id: toolCall.id, content: readNamespace(args.namespace) };

        case 'memory_list':
            return { id: toolCall.id, content: listNamespaces() };

        case 'search_stories':
            return {
                id: toolCall.id,
                content: await searchStoriesWithLLM(args.query as string),
            };

        case 'automation_add': {
            const triggerType = args.trigger_type as 'cron' | 'delay';
            const actionType = args.action_type as 'scene' | 'prompt';

            let trigger: import('./automations').AutomationTrigger;
            if (triggerType === 'cron') {
                if (!args.cron_expr)
                    return {
                        id: toolCall.id,
                        content: 'cron_expr requis pour trigger_type=cron.',
                    };
                trigger = { type: 'cron', expr: args.cron_expr as string };
            } else {
                const minutes = Number(args.delay_minutes);
                if (!minutes || minutes <= 0)
                    return {
                        id: toolCall.id,
                        content:
                            'delay_minutes requis pour trigger_type=delay.',
                    };
                trigger = {
                    type: 'delay',
                    ms: minutes * 60_000,
                    fireAt: Date.now() + minutes * 60_000,
                };
            }

            let action: import('./automations').AutomationAction;
            if (actionType === 'scene') {
                if (!args.scene_id)
                    return {
                        id: toolCall.id,
                        content: 'scene_id requis pour action_type=scene.',
                    };
                action = { type: 'scene', sceneId: args.scene_id as string };
            } else {
                if (!args.prompt_text)
                    return {
                        id: toolCall.id,
                        content: 'prompt_text requis pour action_type=prompt.',
                    };
                action = {
                    type: 'prompt',
                    text: args.prompt_text as string,
                    ...(args.prompt_output
                        ? { output: args.prompt_output as OutputChannel }
                        : {}),
                };
            }

            const automation = addAutomation({
                name: args.name as string,
                trigger,
                action,
                notify: (args.notify as string | undefined) ?? null,
                enabled: true,
            });
            return {
                id: toolCall.id,
                content: `Automation "${automation.name}" créée (id: ${
                    automation.id
                }, trigger: ${
                    automation.trigger.type === 'cron'
                        ? `cron ${automation.trigger.expr}`
                        : `dans ${Math.round(
                              automation.trigger.ms / 60_000,
                          )} min`
                })`,
            };
        }

        case 'automation_list': {
            const automations = loadAutomations();
            if (automations.length === 0)
                return {
                    id: toolCall.id,
                    content: '(aucune automation enregistrée)',
                };
            const lines = automations.map((a) => {
                const trig =
                    a.trigger.type === 'cron'
                        ? `cron: ${a.trigger.expr}`
                        : `dans ${Math.round(
                              (a.trigger.fireAt - Date.now()) / 60_000,
                          )} min`;
                const act =
                    a.action.type === 'scene'
                        ? `scène: ${a.action.sceneId}`
                        : `prompt: "${a.action.text.slice(0, 40)}..."`;
                return `[${a.id}] "${a.name}" — ${trig} — ${act} — ${
                    a.enabled ? '✓' : '✗'
                }`;
            });
            return { id: toolCall.id, content: lines.join('\n') };
        }

        case 'automation_delete':
            return {
                id: toolCall.id,
                content: deleteAutomation(args.id as string)
                    ? `Automation "${args.id}" supprimée.`
                    : `Automation "${args.id}" introuvable.`,
            };

        case 'automation_toggle': {
            const msg = toggleAutomation(args.id as string);
            return {
                id: toolCall.id,
                content: msg ?? `Automation "${args.id}" introuvable.`,
            };
        }

        case 'speak_aloud': {
            const text = String(args.text ?? '').trim();
            if (!text) {
                return { id: toolCall.id, content: 'Erreur : texte vide.' };
            }
            const ok = await speakText(text);
            return {
                id: toolCall.id,
                content: ok
                    ? `Annonce lancée sur l'enceinte : "${text}"`
                    : "Erreur : le pipeline voix ne répond pas, l'annonce n'a pas été lue.",
            };
        }

        case 'notify_user': {
            const message = String(args.message ?? '').trim();
            if (!message) {
                return {
                    id: toolCall.id,
                    content: 'Erreur : message vide.',
                };
            }
            await sendNotification(message);
            return {
                id: toolCall.id,
                content: `Notification envoyée : "${message}"`,
            };
        }

        case 'house_off': {
            if (!callTool) {
                return {
                    id: toolCall.id,
                    content: 'Erreur: callTool indisponible.',
                };
            }
            const results = await Promise.allSettled([
                callTool('turn_off_all_lights', {}),
                callTool('tv_off', {}),
                callTool('cast_stop', {}),
                callTool('stop_music', {}),
                callTool('amp_off', {}),
            ]);
            const failures = results
                .map((r, i) => ({
                    r,
                    name: ['lights', 'tv', 'cast', 'music', 'amp'][i],
                }))
                .filter((x) => x.r.status === 'rejected')
                .map((x) => x.name);
            return {
                id: toolCall.id,
                content: failures.length
                    ? `Tout éteint (échecs partiels: ${failures.join(', ')}).`
                    : 'Tout éteint.',
            };
        }

        case 'scene_list': {
            const scenes = listScenes();
            if (scenes.length === 0)
                return { id: toolCall.id, content: 'Aucune scène disponible.' };
            const lines = scenes.map(
                (s) =>
                    `- ${s.name} (id: ${s.id})${
                        s.builtIn ? ' [intégrée]' : ''
                    }: ${s.description}`,
            );
            return {
                id: toolCall.id,
                content: `${
                    scenes.length
                } scène(s) disponible(s) :\n${lines.join('\n')}`,
            };
        }

        case 'scene_trigger': {
            if (!sceneRunner)
                return {
                    id: toolCall.id,
                    content: 'Erreur: scene runner non disponible.',
                };
            // Accept `id` (canonical), `name` (display name), or legacy `name_or_id`.
            const raw = String(args.id ?? args.name ?? args.name_or_id ?? '');
            const query = raw.toLowerCase();
            const scenes = listScenes();
            const scene =
                scenes.find((s) => s.id === query) ??
                scenes.find((s) => s.name.toLowerCase() === query) ??
                scenes.find((s) => s.name.toLowerCase().includes(query)) ??
                scenes.find((s) => s.id.includes(query));
            if (!scene)
                return {
                    id: toolCall.id,
                    content: `Scène introuvable : "${raw}". Scènes disponibles : ${scenes
                        .map((s) => s.name)
                        .join(', ')}`,
                };
            Logger.info(`Triggering scene "${scene.name}" (${scene.id})`);
            const result = await sceneRunner(scene.id);
            return {
                id: toolCall.id,
                content: result.success
                    ? `Scène "${scene.name}" déclenchée.`
                    : `Erreur lors du déclenchement de "${scene.name}": ${result.error}`,
            };
        }

        case 'secretary_brief': {
            if (!secretaryBriefProvider) {
                return {
                    id: toolCall.id,
                    content: "La secrétaire n'est pas disponible.",
                };
            }
            const scope = parseBriefScope(args.scope);
            // Un point qui échoue ne doit jamais faire échouer tout le tour LLM
            // (Promise.all des tool calls dans runToolCalls) — on rend un contenu
            // d'erreur lisible, comme les autres cases.
            try {
                return {
                    id: toolCall.id,
                    content: await secretaryBriefProvider(scope),
                };
            } catch (err) {
                const message =
                    err instanceof Error ? err.message : String(err);
                Logger.warn(`secretary_brief en échec: ${message}`);
                return {
                    id: toolCall.id,
                    content: `La secrétaire n'a pas pu faire le point : ${message}`,
                };
            }
        }

        case 'techo_due': {
            const today = localYmd(new Date());
            const from =
                typeof args.from === 'string' &&
                /^\d{4}-\d{2}-\d{2}$/.test(args.from)
                    ? args.from
                    : today;
            const to =
                typeof args.to === 'string' &&
                /^\d{4}-\d{2}-\d{2}$/.test(args.to) &&
                args.to >= from
                    ? args.to
                    : addDays(from, 7);
            const r = await fetchDueCards({ from, to, overdue: true });
            return {
                id: toolCall.id,
                content: r.ok
                    ? formatDueForLlm(r.value, today)
                    : `Échéances Techō indisponibles : ${r.message}`,
            };
        }

        case 'techo_complete': {
            if (typeof args.id !== 'string' || !args.id.trim())
                return { id: toolCall.id, content: 'id du post-it manquant' };
            const done = args.done !== false;
            const r = await completeCard(args.id.trim(), done);
            return {
                id: toolCall.id,
                content: r.ok
                    ? `Post-it ${done ? 'coché' : 'décoché'}${
                          r.value ? ` : ${r.value.title}` : ''
                      }.`
                    : `Impossible de modifier le post-it : ${r.message}`,
            };
        }

        case 'watch_for': {
            if (!watchProvider) {
                return {
                    id: toolCall.id,
                    content: "La secrétaire n'est pas disponible.",
                };
            }
            const input = parseWatchFor(args);
            if (typeof input === 'string') {
                return { id: toolCall.id, content: input };
            }
            try {
                return {
                    id: toolCall.id,
                    content: await watchProvider(input),
                };
            } catch (err) {
                const message =
                    err instanceof Error ? err.message : String(err);
                Logger.warn(`watch_for en échec: ${message}`);
                return {
                    id: toolCall.id,
                    content: `Je n'ai pas pu poser cette attente : ${message}`,
                };
            }
        }

        default:
            return null;
    }
}
