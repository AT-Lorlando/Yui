import assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Registre isolé et FRAIS (un tmpdir partagé garde l'état du run précédent).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-llmrouter-'));
process.env.YUI_DATA_DIR = tmp;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.DEEPSEEK_API_KEY;

import { resolveLlm } from './llmRouter';
import { llmFor } from './llm/client';
import { getLlmConfig, llmConfigSaved, saveLlmConfig } from './llm/store';

const OFF = { chat_template_kwargs: { enable_thinking: false } };
const local = {
    id: 'local',
    name: 'Local',
    // Injoignable : le tri LLM échoue vite et retombe sur l'heuristique.
    baseUrl: 'http://127.0.0.1:1',
    model: 'qwen',
    apiKeyEnv: null,
    thinkingToggle: true,
    contextTokens: 32_768,
};
const fast = { ...local, id: 'fast', model: 'petit' };
const claude = {
    id: 'claude',
    name: 'Claude',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-sonnet-5',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
};

async function run(): Promise<void> {
    // Sans llm.json : migration des anciens réglages, rien d'écrit
    fs.mkdirSync(path.join(tmp, 'config'), { recursive: true });
    fs.writeFileSync(
        path.join(tmp, 'config', 'settings.json'),
        JSON.stringify({
            llm: { model: 'qwen-old', baseUrl: 'http://localhost:11435' },
        }),
    );
    assert.strictEqual(getLlmConfig().providers[0].model, 'qwen-old');
    assert.strictEqual(llmConfigSaved(), false);

    // single : chat, raisonnement permis
    saveLlmConfig({ providers: [local], thinking: 'auto' });
    {
        const llm = await resolveLlm('éteins le salon');
        assert.strictEqual(llm.profile, 'local');
        assert.strictEqual(llm.contextTokens, 32_768);
        assert.deepStrictEqual(llm.extraBody, {});
    }
    saveLlmConfig({ providers: [local], thinking: 'never' });
    assert.deepStrictEqual(
        (await resolveLlm('éteins le salon')).extraBody,
        OFF,
    );

    // auto + domotique évidente : chemin court, raisonnement coupé
    saveLlmConfig({
        providers: [local, fast],
        routing: 'auto',
        features: { 'chat.devices': 'fast' },
    });
    {
        const llm = await resolveLlm('allume les lumières du salon');
        assert.strictEqual(llm.category, 'domotique');
        assert.strictEqual(llm.model, 'petit');
        assert.deepStrictEqual(llm.extraBody, OFF);
    }

    // auto + complexe : le cloud choisi n'a pas de clé → repli sur le défaut,
    // raisonnement permis
    saveLlmConfig({
        providers: [local, claude],
        routing: 'auto',
        classifyTimeoutMs: 100,
        features: { 'chat.complex': 'claude' },
    });
    {
        const llm = await resolveLlm(
            'planifie ma semaine en fonction de mon agenda et de la météo',
        );
        assert.strictEqual(llm.category, 'complexe');
        assert.strictEqual(llm.profile, 'local');
        assert.deepStrictEqual(llm.extraBody, {});
    }
    // … avec la clé : Claude, sans paramètre llama.cpp
    process.env.ANTHROPIC_API_KEY = 'sk-test';
    {
        const llm = await resolveLlm(
            'planifie ma semaine en fonction de mon agenda et de la météo',
        );
        assert.strictEqual(llm.profile, 'claude');
        assert.deepStrictEqual(llm.extraBody, {});
    }

    // Fonctionnalités hors ordres : choix propre, sinon défaut
    saveLlmConfig({ providers: [local, claude], features: { mail: 'claude' } });
    assert.strictEqual(llmFor('mail').profile, 'claude');
    assert.strictEqual(llmFor('memory').profile, 'local');
    assert.deepStrictEqual(llmFor('memory').extraBody, OFF);

    console.log('All llmRouter tests passed');
}

run()
    .catch((err) => {
        console.error(err);
        process.exit(1);
    })
    .finally(() => fs.rmSync(tmp, { recursive: true, force: true }));
