/**
 * Clients LLM par fonctionnalité. Tout est OpenAI-compatible : un seul SDK,
 * clients en cache par (URL, clé). La clé est lue dans `process.env` au moment
 * de l'appel, par le nom que porte le fournisseur.
 */
import OpenAI from 'openai';
import Logger from '../../logger';
import {
    providerFor,
    thinkingBody,
    type LlmConfig,
    type LlmFeature,
    type LlmProvider,
} from './config';
import { getLlmConfig } from './store';

export interface LlmChoice {
    client: OpenAI;
    model: string;
    provider: LlmProvider;
    feature: LlmFeature;
    /** Identifiant du fournisseur — pour le journal et les logs. */
    profile: string;
    contextTokens: number;
    /** Corps additionnel (coupure du raisonnement sur llama.cpp). */
    extraBody: Record<string, unknown>;
}

const clientCache = new Map<string, OpenAI>();

/** Clé d'un fournisseur : null si la variable nommée manque. */
export function providerKey(p: LlmProvider): string | null {
    if (!p.apiKeyEnv) return 'sk-no-key';
    return process.env[p.apiKeyEnv] || null;
}

function clientFor(p: LlmProvider, apiKey: string): OpenAI {
    const k = `${p.baseUrl}|${p.apiKeyEnv ?? ''}|${apiKey.slice(-6)}`;
    let c = clientCache.get(k);
    if (!c) {
        c = new OpenAI({ apiKey, baseURL: p.baseUrl });
        clientCache.set(k, c);
    }
    return c;
}

const warnedMissing = new Set<string>();

/** Choix pour une fonctionnalité ; clé absente → repli sur le fournisseur par défaut. */
export function llmFor(
    feature: LlmFeature,
    opts: { thinking?: boolean; config?: LlmConfig } = {},
): LlmChoice {
    const cfg = opts.config ?? getLlmConfig();
    let provider = providerFor(cfg, feature);
    let key = providerKey(provider);
    if (key === null) {
        if (!warnedMissing.has(provider.id)) {
            Logger.warn(
                `[llm] ${provider.id} : ${provider.apiKeyEnv} absente du .env — repli sur « ${cfg.defaultProvider} »`,
            );
            warnedMissing.add(provider.id);
        }
        const fallback =
            cfg.providers.find((p) => p.id === cfg.defaultProvider) ??
            cfg.providers[0];
        provider = fallback;
        key = providerKey(fallback) ?? 'sk-no-key';
    }
    return {
        client: clientFor(provider, key),
        model: provider.model,
        provider,
        feature,
        profile: provider.id,
        contextTokens: provider.contextTokens,
        extraBody: thinkingBody(provider, cfg.thinking, opts.thinking ?? false),
    };
}

/**
 * Appel borné, sans outils — formulations, juge, lecteur de courrier,
 * résumés… Raisonnement coupé quand le fournisseur le permet.
 */
export async function completeFor(
    feature: LlmFeature,
    system: string,
    user: string,
    opts: { maxTokens?: number; temperature?: number } = {},
): Promise<string> {
    const llm = llmFor(feature);
    const response = await llm.client.chat.completions.create({
        model: llm.model,
        messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
        ],
        ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
        ...(opts.temperature !== undefined
            ? { temperature: opts.temperature }
            : {}),
        ...llm.extraBody,
    } as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming);
    return response.choices[0]?.message?.content?.trim() ?? '';
}

/** Essai d'un fournisseur (bouton « Tester » de l'app). */
export async function testProvider(
    p: LlmProvider,
): Promise<{ ok: boolean; ms: number; reply?: string; error?: string }> {
    const t0 = Date.now();
    const key = providerKey(p);
    if (key === null)
        return { ok: false, ms: 0, error: `${p.apiKeyEnv} absente du .env` };
    try {
        const r = await clientFor(p, key).chat.completions.create(
            {
                model: p.model,
                messages: [{ role: 'user', content: 'Réponds juste : OK' }],
                max_tokens: 16,
                temperature: 0,
                ...thinkingBody(p, 'never', false),
            } as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming,
            { timeout: 20_000, maxRetries: 0 },
        );
        return {
            ok: true,
            ms: Date.now() - t0,
            reply: (r.choices[0]?.message?.content ?? '').trim().slice(0, 80),
        };
    } catch (e) {
        return {
            ok: false,
            ms: Date.now() - t0,
            error: (e instanceof Error ? e.message : String(e)).slice(0, 200),
        };
    }
}

/** Modèles annoncés par un fournisseur (`GET /models`), [] si indisponible. */
export async function listModels(p: LlmProvider): Promise<string[]> {
    const key = providerKey(p);
    if (key === null) return [];
    try {
        const page = await clientFor(p, key).models.list({
            timeout: 8_000,
            maxRetries: 0,
        });
        return page.data
            .map((m) => m.id)
            .sort()
            .slice(0, 300);
    } catch {
        return [];
    }
}
