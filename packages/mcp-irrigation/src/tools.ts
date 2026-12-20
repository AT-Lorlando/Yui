import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import {
    AMOUNT_KEYS,
    MAX_IRRIGATION_SECONDS,
    readIrrigationConfig,
} from '@yui/shared';

/**
 * Builds the tool definitions from the current config so the LLM only sees
 * the actual output names, roles and amounts. Called each time ListTools is
 * invoked, so a config change is picked up at the next request.
 */
export function buildIrrigationTools(): Tool[] {
    const cfg = readIrrigationConfig();
    const used = cfg.outputs.filter((o) => o.used);
    const targets = used.map((o) => `"${o.name}" (${o.role})`).join(', ');
    const amounts = AMOUNT_KEYS.map((k) => `"${k}" (${cfg.amounts[k]} s)`).join(
        ', ',
    );

    return [
        {
            name: 'irrigation_status',
            description:
                "État des sorties d'arrosage : nom, rôle (arrosage = apporte de l'eau, vidange = retire le trop-plein), " +
                'en marche ou non, secondes restantes, et problème éventuel (injoignable, non configurée).',
            inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
            name: 'irrigation_start',
            description:
                `Ouvrir une sortie pour une durée donnée ; l'arrêt est automatique, ne rappelle pas stop. Sorties : ${targets}. ` +
                `Niveaux : ${amounts}. ` +
                '"arrose un peu" → "petit", "arrose" sans précision → "normal", "arrose bien/beaucoup" → "grand". ' +
                'Une sortie de vidange ne se lance que si elle est demandée par son nom (« vide le … »), jamais pour arroser.',
            inputSchema: {
                type: 'object',
                properties: {
                    target: {
                        type: 'string',
                        description:
                            'Nom de la sortie, ou "all" pour toutes celles qui arrosent (jamais les vidanges). ' +
                            'Insensible à la casse et aux accents. Sans précision de Jérémy, mets "all".',
                    },
                    amount: {
                        type: 'string',
                        enum: [...AMOUNT_KEYS],
                        description:
                            'Niveau de quantité. Ignoré si `seconds` est donné.',
                    },
                    seconds: {
                        type: 'integer',
                        minimum: 1,
                        maximum: MAX_IRRIGATION_SECONDS,
                        description:
                            'Durée exacte en secondes, seulement si Jérémy en donne une.',
                    },
                },
                required: ['target'],
            },
        },
        {
            name: 'irrigation_stop',
            description:
                "Arrêter immédiatement une sortie, ou toutes (arrosage et vidange). L'arrêt est vérifié.",
            inputSchema: {
                type: 'object',
                properties: {
                    target: {
                        type: 'string',
                        description:
                            'Nom de la sortie, ou "all" (défaut) pour tout arrêter.',
                    },
                },
                required: [],
            },
        },
        {
            name: 'irrigation_discover_dps',
            description:
                'Debug — dump des DPS Tuya bruts. Setup uniquement, ne pas appeler en production.',
            inputSchema: { type: 'object', properties: {}, required: [] },
        },
    ];
}
