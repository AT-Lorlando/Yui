// IA — fournisseurs et choix par fonctionnalité (data/config/llm.json).
//
// ⚠️ Monté sur '/' : auth PAR ROUTE, jamais en `router.use` (cf. effects.ts).
// Les clés ne sortent jamais : seuls les NOMS de variables `*_API_KEY` du .env
// et leur présence sont exposés.
import express from 'express';
import {
    FEATURE_INFO,
    LlmConfigError,
    normalizeProvider,
} from '../../orchestrator/llm/config';
import { listModels, testProvider } from '../../orchestrator/llm/client';
import {
    getLlmConfig,
    llmConfigSaved,
    saveLlmConfig,
} from '../../orchestrator/llm/store';
import type { RequireAuth } from './helpers';

/** Variables de clé connues : présentes dans l'env ou citées par un fournisseur. */
export function keyNames(
    env: Record<string, string | undefined>,
    referenced: (string | null)[],
): { name: string; set: boolean }[] {
    const names = new Set<string>();
    for (const k of Object.keys(env))
        if (/^[A-Z][A-Z0-9_]*_API_KEY$/.test(k)) names.add(k);
    for (const r of referenced) if (r) names.add(r);
    return [...names].sort().map((name) => ({ name, set: !!env[name] }));
}

function view() {
    const config = getLlmConfig();
    return {
        config,
        saved: llmConfigSaved(),
        features: FEATURE_INFO,
        keys: keyNames(
            process.env,
            config.providers.map((p) => p.apiKeyEnv),
        ),
    };
}

function badRequest(res: any, err: unknown): void {
    if (err instanceof LlmConfigError) {
        res.status(400).json({ error: err.message });
        return;
    }
    res.status(500).json({
        error: err instanceof Error ? err.message : String(err),
    });
}

export function llmRoutes(requireAuth: RequireAuth): express.Router {
    const r = express.Router();

    r.get('/llm', requireAuth, (_req: any, res: any) => {
        res.json(view());
    });

    r.put('/llm', requireAuth, (req: any, res: any) => {
        try {
            saveLlmConfig(req.body ?? {});
            res.json(view());
        } catch (err) {
            badRequest(res, err);
        }
    });

    // Essai d'un fournisseur, enregistré ou non (le formulaire de l'app).
    r.post('/llm/test', requireAuth, async (req: any, res: any) => {
        try {
            const p = normalizeProvider(req.body?.provider);
            res.json(await testProvider(p));
        } catch (err) {
            badRequest(res, err);
        }
    });

    r.post('/llm/models', requireAuth, async (req: any, res: any) => {
        try {
            const p = normalizeProvider(req.body?.provider);
            res.json({ models: await listModels(p) });
        } catch (err) {
            badRequest(res, err);
        }
    });

    return r;
}
