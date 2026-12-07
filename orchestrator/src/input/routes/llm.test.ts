// Routes /llm : lecture (clés par nom seulement), validation, enregistrement.
import assert from 'assert';
import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-llm-routes-'));
process.env.YUI_DATA_DIR = tmp;
process.env.ZZTEST_API_KEY = 'sk-secret-value-123';
delete process.env.ANTHROPIC_API_KEY;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { llmRoutes, keyNames } = require('./llm');

const requireAuth = (req: any, res: any, next: any) =>
    req.headers.authorization === 'Bearer t'
        ? next()
        : res.status(401).json({ error: 'unauthorized' });

async function run(): Promise<void> {
    assert.deepStrictEqual(
        keyNames({ A_API_KEY: 'x', OTHER: 'y' }, ['B_API_KEY', null]),
        [
            { name: 'A_API_KEY', set: true },
            { name: 'B_API_KEY', set: false },
        ],
    );

    const app = express();
    app.use(express.json());
    app.use('/', llmRoutes(requireAuth));
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as any).port;
    const call = (method: string, p: string, body?: unknown, auth = true) =>
        fetch(`http://127.0.0.1:${port}${p}`, {
            method,
            headers: {
                'Content-Type': 'application/json',
                ...(auth ? { Authorization: 'Bearer t' } : {}),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    try {
        assert.strictEqual(
            (await call('GET', '/llm', undefined, false)).status,
            401,
        );

        const g = await call('GET', '/llm');
        assert.strictEqual(g.status, 200);
        const text = await g.text();
        assert.ok(!text.includes('sk-secret-value-123'), 'aucune clé en clair');
        const v = JSON.parse(text);
        assert.strictEqual(v.saved, false);
        assert.ok(v.features.some((f: any) => f.id === 'mail'));
        assert.ok(
            v.keys.some((k: any) => k.name === 'ZZTEST_API_KEY' && k.set),
        );

        const cfg = {
            providers: [
                {
                    id: 'local',
                    name: 'Local',
                    baseUrl: 'http://127.0.0.1:1',
                    model: 'q',
                    thinkingToggle: true,
                },
                {
                    id: 'claude',
                    name: 'Claude',
                    baseUrl: 'https://api.anthropic.com/v1',
                    model: 'c',
                    apiKeyEnv: 'ANTHROPIC_API_KEY',
                },
            ],
            features: { mail: 'claude' },
        };
        const bad = await call('PUT', '/llm', {
            ...cfg,
            features: { mail: 'x' },
        });
        assert.strictEqual(bad.status, 400);
        assert.match((await bad.json()).error, /inconnu/);
        assert.strictEqual(
            fs.existsSync(path.join(tmp, 'config', 'llm.json')),
            false,
        );

        const ok = await call('PUT', '/llm', cfg);
        assert.strictEqual(ok.status, 200);
        const saved = await ok.json();
        assert.strictEqual(saved.saved, true);
        assert.strictEqual(saved.config.features.mail, 'claude');
        assert.ok(
            saved.keys.some(
                (k: any) => k.name === 'ANTHROPIC_API_KEY' && !k.set,
            ),
        );

        // Essai : clé absente → échec lisible, sans réseau
        const t = await call('POST', '/llm/test', {
            provider: cfg.providers[1],
        });
        const tr = await t.json();
        assert.strictEqual(tr.ok, false);
        assert.match(tr.error, /ANTHROPIC_API_KEY/);
        assert.strictEqual(
            (await call('POST', '/llm/test', { provider: { id: 'x' } })).status,
            400,
        );
        console.log('llm routes OK');
    } finally {
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});
