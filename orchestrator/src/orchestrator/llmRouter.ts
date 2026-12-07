import Logger from '../logger';
import {
    classifyOrder,
    isComplexOrder,
    type OrderCategory,
} from './llmClassifier';
import { llmFor, type LlmChoice as BaseChoice } from './llm/client';
import { getLlmConfig } from './llm/store';

export { isComplexOrder };

/**
 * Routage des ORDRES (voix, chat) — quel fournisseur et quel régime de
 * raisonnement, selon `data/config/llm.json` (réglé dans l'app, relu à chaque
 * ordre) :
 *  - `routing: 'single'` : le fournisseur de `chat`, raisonnement permis ;
 *  - `routing: 'auto'` : le tri (llmClassifier.ts : chemin court 0 ms → LLM
 *    éclair sur le fournisseur `classifier` → heuristique) choisit
 *    `chat.devices` (domotique, raisonnement coupé), `chat` (conversation,
 *    coupé) ou `chat.complex` (raisonnement permis).
 * `thinking` (auto/always/never) force le régime des fournisseurs qui savent
 * le couper ; les autres fonctionnalités passent par `llm/client.ts`.
 */

export interface LlmChoice extends BaseChoice {
    /** Catégorie détectée (routage auto) — pour le journal/les logs. */
    category?: OrderCategory;
}

export async function resolveLlm(order?: string): Promise<LlmChoice> {
    const config = getLlmConfig();
    if (config.routing !== 'auto')
        return llmFor('chat', { thinking: true, config });
    if (!order) return llmFor('chat', { config });

    const classifier = llmFor('classifier', { config });
    const { category, source } = await classifyOrder(
        order,
        classifier.client,
        classifier.model,
        {
            timeoutMs: config.classifyTimeoutMs,
            extraBody: classifier.extraBody,
        },
    );
    Logger.info(`[llm] ordre classé "${category}" (${source})`);

    if (category === 'complexe')
        return {
            ...llmFor('chat.complex', { thinking: true, config }),
            category,
        };
    if (category === 'domotique')
        return { ...llmFor('chat.devices', { config }), category };
    return { ...llmFor('chat', { config }), category };
}
