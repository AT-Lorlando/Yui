import assert from 'assert';
import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-now-routes-'));
process.env.YUI_DATA_DIR = tmp;

const { nowRoutes } = require('./now') as typeof import('./now');
const { NOW_MAX } =
    require('../../orchestrator/now/model') as typeof import('../../orchestrator/now/model');

const requireAuth = (req: any, res: any, next: any) =>
    req.headers.authorization === 'Bearer t'
        ? next()
        : res.status(401).json({ error: 'unauthorized' });

async function run(): Promise<void> {
    const app = express();
    app.use(express.json());
    app.use('/', nowRoutes(requireAuth));
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as any).port;
    const call = async (
        method: string,
        p: string,
        body?: unknown,
        auth = true,
    ): Promise<{ status: number; body: any }> => {
        const r = await fetch(`http://127.0.0.1:${port}${p}`, {
            method,
            headers: {
                'Content-Type': 'application/json',
                ...(auth ? { Authorization: 'Bearer t' } : {}),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: r.status, body: await r.json() };
    };
    try {
        for (const [m, p] of [
            ['GET', '/now'],
            ['POST', '/now'],
            ['PUT', '/now/x'],
            ['DELETE', '/now/x'],
        ])
            assert.strictEqual(
                (await call(m, p, m === 'GET' ? undefined : {}, false)).status,
                401,
            );

        assert.deepStrictEqual(await call('GET', '/now'), {
            status: 200,
            body: { items: [], max: NOW_MAX },
        });
        const made = await call('POST', '/now', { title: 'Mission Alpha' });
        assert.strictEqual(made.status, 201);
        assert.strictEqual(made.body.title, 'Mission Alpha');
        assert.strictEqual((await call('POST', '/now', {})).status, 400);

        const put = await call('PUT', `/now/${made.body.id}`, {
            title: 'Mission Alpha',
            note: 'démarre',
        });
        assert.strictEqual(put.status, 200);
        assert.strictEqual(put.body.note, 'démarre');
        assert.strictEqual(
            (await call('PUT', '/now/absent', { title: 'X' })).status,
            404,
        );
        await call('POST', '/now', { title: 'Vacances' });
        assert.strictEqual(
            (await call('PUT', `/now/${made.body.id}`, { title: 'vacances' }))
                .status,
            409,
        );
        for (let i = 2; i < NOW_MAX; i++)
            await call('POST', '/now', { title: `Contexte ${i}` });
        assert.strictEqual(
            (await call('POST', '/now', { title: 'De trop' })).status,
            409,
        );

        assert.strictEqual(
            (await call('DELETE', `/now/${made.body.id}`)).status,
            200,
        );
        assert.strictEqual(
            (await call('DELETE', `/now/${made.body.id}`)).status,
            404,
        );

        // Fichier abîmé : la page dit l'erreur, elle ne montre pas une liste
        // vide qui inviterait à tout ressaisir.
        fs.writeFileSync(path.join(tmp, 'config', 'now.json'), '{');
        assert.strictEqual((await call('GET', '/now')).status, 500);
        assert.strictEqual(
            (await call('POST', '/now', { title: 'X' })).status,
            500,
        );
        console.log('now.test.ts (routes) ok');
    } finally {
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}
run().catch((e) => {
    console.error(e);
    process.exit(1);
});
