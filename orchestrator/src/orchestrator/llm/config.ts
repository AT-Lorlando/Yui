/**
 * IA — fournisseurs et choix par fonctionnalité (`data/config/llm.json`).
 *
 * Un fournisseur = un point d'accès OpenAI-compatible (URL, modèle) et le NOM
 * de la variable d'env qui porte sa clé (jamais la clé elle-même : les clés
 * restent dans le .env). Chaque fonctionnalité désigne un fournisseur ; sans
 * choix, elle prend `defaultProvider`.
 *
 * Pur et testé (`config.test.ts`) : normalisation, validation, migration des
 * anciens réglages `settings.json llm` + variables LLM_* du .env.
 */

export type ThinkingPolicy = 'auto' | 'always' | 'never';

export interface LlmProvider {
    id: string;
    name: string;
    baseUrl: string;
    model: string;
    /** Nom de la variable d'env de la clé (`…_API_KEY`), null = pas de clé. */
    apiKeyEnv: string | null;
    /**
     * Le serveur comprend `chat_template_kwargs.enable_thinking` (llama.cpp,
     * Qwen3) : on peut couper le raisonnement. Faux chez les clouds (paramètre
     * inconnu, parfois refusé).
     */
    thinkingToggle: boolean;
    /** Fenêtre de contexte du modèle, en tokens. */
    contextTokens: number;
    /**
     * Ne jamais envoyer `temperature`/`top_p` : Claude 4.7+ (endpoint
     * compatible OpenAI d'Anthropic) répond 400 à toute valeur non par défaut.
     * Absent = vrai pour api.anthropic.com, faux sinon.
     */
    noTemperature: boolean;
}

export const LLM_FEATURES = [
    'chat',
    'chat.devices',
    'chat.complex',
    'classifier',
    'proactive',
    'mail',
    'agenda',
    'parcels',
    'memory',
] as const;
export type LlmFeature = (typeof LLM_FEATURES)[number];

export interface FeatureInfo {
    id: LlmFeature;
    label: string;
    description: string;
    /** Ne sert que si `routing` = 'auto'. */
    autoOnly?: boolean;
}

export const FEATURE_INFO: FeatureInfo[] = [
    {
        id: 'chat',
        label: 'Conversation',
        description:
            'Ordres à la voix et dans le chat (et, en routage auto, les questions simples).',
    },
    {
        id: 'chat.devices',
        label: 'Ordres domotiques',
        description: 'Lumières, musique, TV… quand le tri les reconnaît.',
        autoOnly: true,
    },
    {
        id: 'chat.complex',
        label: 'Ordres complexes',
        description:
            'Planification, rédaction, raisonnement en plusieurs étapes.',
        autoOnly: true,
    },
    {
        id: 'classifier',
        label: 'Tri des ordres',
        description:
            'Décide en ~200 ms si un ordre est domotique, simple ou complexe.',
        autoOnly: true,
    },
    {
        id: 'proactive',
        label: 'Secrétaire',
        description: 'Juge des interventions, points du matin et formulations.',
    },
    {
        id: 'mail',
        label: 'Lecteur de courrier',
        description:
            'Lit les mails et décide de ce qui mérite une notification.',
    },
    {
        id: 'agenda',
        label: "Secrétaire d'agenda",
        description: 'Annote les événements de l’agenda.',
    },
    {
        id: 'parcels',
        label: 'Colis',
        description: 'Lit les mails de livraison.',
    },
    {
        id: 'memory',
        label: 'Mémoire des conversations',
        description: 'Résume les conversations finies et les retrouve.',
    },
];

export interface LlmConfig {
    providers: LlmProvider[];
    defaultProvider: string;
    /** Fournisseur par fonctionnalité ; absent = `defaultProvider`. */
    features: Partial<Record<LlmFeature, string>>;
    /** 'single' : `chat` pour tous les ordres ; 'auto' : tri puis routage. */
    routing: 'single' | 'auto';
    /** Raisonnement des fournisseurs qui savent le couper (thinkingToggle). */
    thinking: ThinkingPolicy;
    /** Délai max du tri LLM avant repli heuristique. */
    classifyTimeoutMs: number;
}

export const DEFAULT_CONTEXT_TOKENS = 65_536;
export const DEFAULT_CLASSIFY_TIMEOUT_MS = 900;

const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const KEY_ENV_RE = /^[A-Z][A-Z0-9_]{0,60}_API_KEY$/;

export class LlmConfigError extends Error {}

function isObj(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
    return typeof v === 'string' ? v.trim() : '';
}

/** Valide un fournisseur ; lève `LlmConfigError` (message lisible). */
export function normalizeProvider(raw: unknown): LlmProvider {
    if (!isObj(raw)) throw new LlmConfigError('fournisseur invalide');
    const id = str(raw.id);
    if (!ID_RE.test(id))
        throw new LlmConfigError(
            `identifiant de fournisseur invalide « ${id} » (a-z, 0-9, tirets)`,
        );
    const name = str(raw.name) || id;
    if (name.length > 60) throw new LlmConfigError(`${id} : nom trop long`);
    const baseUrl = str(raw.baseUrl).replace(/\/+$/, '');
    let url: URL;
    try {
        url = new URL(baseUrl);
    } catch {
        throw new LlmConfigError(`${id} : URL invalide`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
        throw new LlmConfigError(`${id} : URL http(s) attendue`);
    const model = str(raw.model);
    if (!model || model.length > 200)
        throw new LlmConfigError(`${id} : modèle requis`);
    let apiKeyEnv: string | null = null;
    if (
        raw.apiKeyEnv !== null &&
        raw.apiKeyEnv !== undefined &&
        str(raw.apiKeyEnv)
    ) {
        apiKeyEnv = str(raw.apiKeyEnv);
        if (!KEY_ENV_RE.test(apiKeyEnv))
            throw new LlmConfigError(
                `${id} : la clé est désignée par le nom d'une variable du .env finissant par _API_KEY`,
            );
    }
    const ctx =
        raw.contextTokens === undefined || raw.contextTokens === null
            ? DEFAULT_CONTEXT_TOKENS
            : Number(raw.contextTokens);
    if (!Number.isInteger(ctx) || ctx < 2048 || ctx > 2_000_000)
        throw new LlmConfigError(
            `${id} : contexte entre 2048 et 2000000 tokens`,
        );
    return {
        id,
        name,
        baseUrl,
        model,
        apiKeyEnv,
        thinkingToggle: raw.thinkingToggle === true,
        contextTokens: ctx,
        noTemperature:
            typeof raw.noTemperature === 'boolean'
                ? raw.noTemperature
                : isAnthropicHost(url),
    };
}

function isAnthropicHost(url: URL): boolean {
    return url.hostname === 'api.anthropic.com';
}

const SAMPLING_PARAMS = ['temperature', 'top_p'] as const;

/**
 * Corps de requête sans les paramètres que le fournisseur refuse. Renvoie le
 * même objet quand il n'y a rien à retirer.
 */
export function withoutUnsupported<T extends Record<string, unknown>>(
    body: T,
    provider: Pick<LlmProvider, 'noTemperature'>,
): T {
    if (!provider.noTemperature) return body;
    if (!SAMPLING_PARAMS.some((k) => k in body)) return body;
    const out: Record<string, unknown> = { ...body };
    for (const k of SAMPLING_PARAMS) delete out[k];
    return out as T;
}

/** Valide une config complète (corps de `PUT /llm`). */
export function normalizeLlmConfig(raw: unknown): LlmConfig {
    if (!isObj(raw)) throw new LlmConfigError('configuration invalide');
    if (!Array.isArray(raw.providers) || raw.providers.length === 0)
        throw new LlmConfigError('au moins un fournisseur est requis');
    if (raw.providers.length > 20)
        throw new LlmConfigError('20 fournisseurs au plus');
    const providers = raw.providers.map(normalizeProvider);
    const ids = new Set<string>();
    for (const p of providers) {
        if (ids.has(p.id))
            throw new LlmConfigError(`identifiant en double « ${p.id} »`);
        ids.add(p.id);
    }
    const defaultProvider = str(raw.defaultProvider) || providers[0].id;
    if (!ids.has(defaultProvider))
        throw new LlmConfigError(
            `fournisseur par défaut inconnu « ${defaultProvider} »`,
        );
    const features: LlmConfig['features'] = {};
    if (raw.features !== undefined && raw.features !== null) {
        if (!isObj(raw.features))
            throw new LlmConfigError('features : objet attendu');
        for (const [k, v] of Object.entries(raw.features)) {
            if (!(LLM_FEATURES as readonly string[]).includes(k))
                throw new LlmConfigError(`fonctionnalité inconnue « ${k} »`);
            if (v === null || v === undefined || v === '') continue;
            if (typeof v !== 'string' || !ids.has(v))
                throw new LlmConfigError(
                    `${k} : fournisseur inconnu « ${String(v)} »`,
                );
            features[k as LlmFeature] = v;
        }
    }
    const routing = raw.routing === 'auto' ? 'auto' : 'single';
    if (
        raw.routing !== undefined &&
        raw.routing !== 'auto' &&
        raw.routing !== 'single'
    )
        throw new LlmConfigError('routing : single ou auto');
    const thinking = raw.thinking ?? 'auto';
    if (thinking !== 'auto' && thinking !== 'always' && thinking !== 'never')
        throw new LlmConfigError('thinking : auto, always ou never');
    const timeout =
        raw.classifyTimeoutMs === undefined || raw.classifyTimeoutMs === null
            ? DEFAULT_CLASSIFY_TIMEOUT_MS
            : Number(raw.classifyTimeoutMs);
    if (!Number.isInteger(timeout) || timeout < 100 || timeout > 30_000)
        throw new LlmConfigError('classifyTimeoutMs entre 100 et 30000');
    return {
        providers,
        defaultProvider,
        features,
        routing,
        thinking,
        classifyTimeoutMs: timeout,
    };
}

/** Fournisseur effectif d'une fonctionnalité. */
export function providerFor(cfg: LlmConfig, feature: LlmFeature): LlmProvider {
    const want = cfg.features[feature];
    const byId = (id: string | undefined) =>
        id ? cfg.providers.find((p) => p.id === id) : undefined;
    // Les ordres domotiques/complexes sans choix héritent de la conversation.
    const parent =
        feature === 'chat.devices' || feature === 'chat.complex'
            ? byId(cfg.features.chat)
            : undefined;
    return (
        byId(want) ?? parent ?? byId(cfg.defaultProvider) ?? cfg.providers[0]
    );
}

const PRESETS: Record<
    string,
    Omit<LlmProvider, 'model'> & { modelEnv: string; model: string }
> = {
    deepseek: {
        id: 'deepseek',
        name: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        modelEnv: 'DEEPSEEK_MODEL',
        apiKeyEnv: 'DEEPSEEK_API_KEY',
        thinkingToggle: false,
        contextTokens: 65_536,
        noTemperature: false,
    },
    claude: {
        id: 'claude',
        name: 'Claude',
        baseUrl: 'https://api.anthropic.com/v1',
        model: 'claude-sonnet-5-5',
        modelEnv: 'CLAUDE_MODEL',
        apiKeyEnv: 'ANTHROPIC_API_KEY',
        thinkingToggle: false,
        contextTokens: 200_000,
        noTemperature: true,
    },
};

type Env = Record<string, string | undefined>;

function localKeyEnv(env: Env): string | null {
    if (env.LLM_API_KEY) return 'LLM_API_KEY';
    if (env.OPENAI_API_KEY) return 'OPENAI_API_KEY';
    return null;
}

/**
 * Première config, depuis les anciens réglages (`settings.json llm` :
 * model, baseUrl, profile, smartProfile, thinking, fastBaseUrl, fastModel) et
 * le .env (LLM_*, DEEPSEEK_MODEL, CLAUDE_MODEL) — reproduit le comportement
 * d'avant. N'écrit rien.
 */
export function migrateLegacy(legacy: unknown, env: Env): LlmConfig {
    const l = isObj(legacy) ? legacy : {};
    const pick = (k: string, e: string) => str(l[k]) || str(env[e]);
    const ctx = Number(env.LLM_CONTEXT_TOKENS) || DEFAULT_CONTEXT_TOKENS;
    const isLocalUrl = (u: string) =>
        /localhost|127\.0\.0\.1|\b10\.|\b192\.168\./.test(u);

    const baseUrl =
        pick('baseUrl', 'LLM_BASE_URL') || 'https://api.openai.com/v1';
    const providers: LlmProvider[] = [
        {
            id: 'local',
            name: isLocalUrl(baseUrl) ? 'Local' : 'Principal',
            baseUrl: baseUrl.replace(/\/+$/, ''),
            model: pick('model', 'LLM_MODEL') || 'gpt-4o-mini',
            apiKeyEnv: localKeyEnv(env),
            thinkingToggle: isLocalUrl(baseUrl),
            contextTokens: ctx,
            noTemperature: /api\.anthropic\.com/.test(baseUrl),
        },
    ];
    const fastUrl = pick('fastBaseUrl', 'LLM_FAST_BASE_URL');
    const fastModel = pick('fastModel', 'LLM_FAST_MODEL');
    if (fastUrl && fastModel) {
        providers.push({
            id: 'fast',
            name: 'Petit modèle',
            baseUrl: fastUrl.replace(/\/+$/, ''),
            model: fastModel,
            apiKeyEnv: localKeyEnv(env),
            thinkingToggle: true,
            contextTokens: ctx,
            noTemperature: false,
        });
    }
    // Les presets cloud n'apparaissent que si leur clé est posée.
    for (const p of Object.values(PRESETS)) {
        if (!p.apiKeyEnv || !env[p.apiKeyEnv]) continue;
        const { modelEnv, ...rest } = p;
        providers.push({ ...rest, model: str(env[modelEnv]) || p.model });
    }
    const has = (id: string) => providers.some((p) => p.id === id);

    const profile = pick('profile', 'LLM_PROFILE') || 'custom';
    const smart = pick('smartProfile', 'LLM_SMART_PROFILE') || 'claude';
    const thinkingRaw = pick('thinking', 'LLM_THINKING');
    const thinking: ThinkingPolicy =
        thinkingRaw === 'always' || thinkingRaw === 'never'
            ? thinkingRaw
            : 'auto';
    const timeout = Number(env.LLM_CLASSIFY_TIMEOUT_MS);

    const features: LlmConfig['features'] = {};
    let routing: LlmConfig['routing'] = 'single';
    let defaultProvider = 'local';
    if (profile === 'auto') {
        routing = 'auto';
        if (has(smart)) features['chat.complex'] = smart;
        if (has('fast')) {
            features['chat.devices'] = 'fast';
            features.classifier = 'fast';
        }
    } else if (profile !== 'custom' && has(profile)) {
        // Profil cloud fixe : il ne valait que pour les ordres, le reste
        // (proactivité, courrier…) restait sur le local.
        features.chat = profile;
    }
    return {
        providers,
        defaultProvider,
        features,
        routing,
        thinking,
        classifyTimeoutMs:
            Number.isInteger(timeout) && timeout >= 100 && timeout <= 30_000
                ? timeout
                : DEFAULT_CLASSIFY_TIMEOUT_MS,
    };
}

/** Corps à joindre à la requête pour couper (ou non) le raisonnement. */
export function thinkingBody(
    provider: LlmProvider,
    policy: ThinkingPolicy,
    wantThinking: boolean,
): Record<string, unknown> {
    if (!provider.thinkingToggle) return {};
    const on =
        policy === 'always' ? true : policy === 'never' ? false : wantThinking;
    return on ? {} : { chat_template_kwargs: { enable_thinking: false } };
}
