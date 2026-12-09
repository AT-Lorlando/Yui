import assert from 'assert';
import {
    migrateLegacy,
    normalizeLlmConfig,
    providerFor,
    thinkingBody,
    withoutUnsupported,
    LlmConfigError,
} from './config';

const local = {
    id: 'local',
    name: 'Local',
    baseUrl: 'http://localhost:11435/',
    model: 'qwen',
    apiKeyEnv: null,
    thinkingToggle: true,
};
const cloud = {
    id: 'claude',
    name: 'Claude',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-sonnet-5',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
};

function throws(raw: unknown, re: RegExp): void {
    assert.throws(
        () => normalizeLlmConfig(raw),
        (e: unknown) => e instanceof LlmConfigError && re.test(e.message),
    );
}

function run(): void {
    // Normalisation : URL sans / final, défauts, fournisseur par défaut = premier
    const cfg = normalizeLlmConfig({ providers: [local, cloud] });
    assert.strictEqual(cfg.providers[0].baseUrl, 'http://localhost:11435');
    assert.strictEqual(cfg.providers[0].contextTokens, 65_536);
    assert.strictEqual(cfg.providers[1].thinkingToggle, false);
    assert.strictEqual(cfg.defaultProvider, 'local');
    assert.strictEqual(cfg.routing, 'single');
    assert.strictEqual(cfg.thinking, 'auto');
    assert.strictEqual(cfg.classifyTimeoutMs, 900);

    // Validation
    throws({ providers: [] }, /au moins un/);
    throws({ providers: [local, local] }, /double/);
    throws({ providers: [{ ...local, id: 'Pas Bon' }] }, /identifiant/);
    throws({ providers: [{ ...local, baseUrl: 'ftp://x' }] }, /http/);
    throws({ providers: [{ ...local, model: '' }] }, /modèle/);
    // La clé se désigne par un NOM de variable *_API_KEY, jamais en clair
    throws({ providers: [{ ...local, apiKeyEnv: 'sk-abc123' }] }, /_API_KEY/);
    throws(
        { providers: [{ ...local, apiKeyEnv: 'BEARER_TOKEN' }] },
        /_API_KEY/,
    );
    throws({ providers: [local], defaultProvider: 'x' }, /défaut inconnu/);
    throws({ providers: [local], features: { nope: 'local' } }, /inconnue/);
    throws(
        { providers: [local], features: { mail: 'x' } },
        /fournisseur inconnu/,
    );
    throws({ providers: [local], routing: 'smart' }, /routing/);
    // Un choix vide = hérite (retiré)
    assert.deepStrictEqual(
        normalizeLlmConfig({ providers: [local], features: { mail: '' } })
            .features,
        {},
    );

    // providerFor : choix > parent chat (domotique/complexe) > défaut
    const f = normalizeLlmConfig({
        providers: [local, cloud],
        features: { chat: 'claude', mail: 'local' },
    });
    assert.strictEqual(providerFor(f, 'mail').id, 'local');
    assert.strictEqual(providerFor(f, 'chat.complex').id, 'claude');
    assert.strictEqual(providerFor(f, 'proactive').id, 'local');

    // thinkingBody : seulement pour les fournisseurs qui savent le couper
    const [pl, pc] = f.providers;
    const off = { chat_template_kwargs: { enable_thinking: false } };
    assert.deepStrictEqual(thinkingBody(pl, 'auto', false), off);
    assert.deepStrictEqual(thinkingBody(pl, 'auto', true), {});
    assert.deepStrictEqual(thinkingBody(pl, 'always', false), {});
    assert.deepStrictEqual(thinkingBody(pl, 'never', true), off);
    assert.deepStrictEqual(thinkingBody(pc, 'never', false), {});

    // Migration : réglages d'avant (settings.json llm + .env)
    const m1 = migrateLegacy(
        { model: 'qwen3.6', baseUrl: 'http://localhost:11435' },
        { LLM_API_KEY: 'x' },
    );
    assert.strictEqual(m1.providers.length, 1);
    assert.strictEqual(m1.providers[0].model, 'qwen3.6');
    assert.strictEqual(m1.providers[0].apiKeyEnv, 'LLM_API_KEY');
    assert.strictEqual(m1.providers[0].thinkingToggle, true);
    assert.strictEqual(m1.routing, 'single');
    assert.deepStrictEqual(m1.features, {});
    normalizeLlmConfig(m1); // la migration est toujours valide

    // .env seul, cloud par défaut, sans clé locale
    const m2 = migrateLegacy(undefined, {
        LLM_BASE_URL: 'https://api.deepseek.com',
        LLM_MODEL: 'deepseek-chat',
    });
    assert.strictEqual(m2.providers[0].thinkingToggle, false);
    assert.strictEqual(m2.providers[0].apiKeyEnv, null);

    // Auto + petit modèle + smart Claude (clé présente) → routage reproduit
    const m3 = migrateLegacy(
        {
            model: 'qwen',
            baseUrl: 'http://localhost:11435',
            profile: 'auto',
            smartProfile: 'claude',
            thinking: 'never',
            fastBaseUrl: 'http://localhost:11436',
            fastModel: 'qwen-1.7b',
        },
        {
            ANTHROPIC_API_KEY: 'k',
            CLAUDE_MODEL: 'claude-opus-5',
            LLM_CLASSIFY_TIMEOUT_MS: '600',
        },
    );
    assert.strictEqual(m3.routing, 'auto');
    assert.strictEqual(m3.thinking, 'never');
    assert.strictEqual(m3.classifyTimeoutMs, 600);
    assert.deepStrictEqual(m3.features, {
        'chat.complex': 'claude',
        'chat.devices': 'fast',
        classifier: 'fast',
    });
    assert.strictEqual(
        m3.providers.find((p) => p.id === 'claude')?.model,
        'claude-opus-5',
    );
    normalizeLlmConfig(m3);

    // Smart sans clé → pas de fournisseur cloud, complexe hérite de chat
    const m4 = migrateLegacy({ profile: 'auto', smartProfile: 'claude' }, {});
    assert.deepStrictEqual(m4.features, {});

    // Profil cloud fixe : seuls les ordres y allaient
    const m5 = migrateLegacy(
        { profile: 'deepseek' },
        { DEEPSEEK_API_KEY: 'k' },
    );
    assert.deepStrictEqual(m5.features, { chat: 'deepseek' });
    assert.strictEqual(m5.defaultProvider, 'local');

    // temperature : coupée d'office chez Anthropic (Claude 4.7+ la refuse), gardée ailleurs
    const nt = normalizeLlmConfig({ providers: [local, cloud] });
    assert.strictEqual(nt.providers[0].noTemperature, false);
    assert.strictEqual(nt.providers[1].noTemperature, true);
    const forced = normalizeLlmConfig({
        providers: [
            { ...local, noTemperature: true },
            { ...cloud, noTemperature: false },
        ],
    });
    assert.strictEqual(forced.providers[0].noTemperature, true);
    assert.strictEqual(forced.providers[1].noTemperature, false);
    const body = { model: 'm', temperature: 0, top_p: 0.9, max_tokens: 20 };
    assert.deepStrictEqual(withoutUnsupported(body, nt.providers[1]), {
        model: 'm',
        max_tokens: 20,
    });
    assert.strictEqual(withoutUnsupported(body, nt.providers[0]), body);

    // Préréglage Claude : Sonnet 5.5
    const m6 = migrateLegacy({}, { ANTHROPIC_API_KEY: 'k' });
    const claude = m6.providers.find((p) => p.id === 'claude');
    assert.strictEqual(claude?.model, 'claude-sonnet-5-5');
    assert.strictEqual(claude?.noTemperature, true);

    console.log('llm/config tests OK');
}

run();
