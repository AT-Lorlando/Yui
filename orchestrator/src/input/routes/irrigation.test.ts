// /irrigation/config : lecture, enregistrement, refus expliqué.
import assert from 'assert';
import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-irrigation-routes-'));
process.env.YUI_DATA_DIR = tmp;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { configRoutes } = require('./config');

async function run() {
    const refreshed: string[] = [];
    const app = express();
    app.use(express.json());
    app.use(
        '/',
        configRoutes((_q: any, _r: any, next: any) => next(), {
            reconnect: async () => true,
            refreshTools: async (name: string) => {
                refreshed.push(name);
            },
        }),
    );
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, r));
    const url = `http://127.0.0.1:${
        (server.address() as any).port
    }/irrigation/config`;
    const put = (body: unknown) =>
        fetch(url, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
    try {
        const cfg = (await (await fetch(url)).json()) as any;
        assert.strictEqual(cfg.outputs.length, 5);
        Object.assign(cfg.outputs[2], { name: 'Fougère', used: true });
        const ok = await put(cfg);
        assert.strictEqual(ok.status, 200);
        assert.strictEqual(
            ((await (await fetch(url)).json()) as any).outputs[2].name,
            'Fougère',
        );
        cfg.outputs[2].name = '';
        const ko = await put(cfg);
        assert.strictEqual(ko.status, 400);
        assert.match(((await ko.json()) as any).error, /nom/);
        // l'assistant apprend les nouveaux noms, sans redémarrage
        assert.deepStrictEqual(refreshed, ['mcp-irrigation']);
    } finally {
        server.close();
    }
}

run()
    .then(() => {
        console.log('/irrigation/config : OK');
        process.exit(0);
    })
    .catch((e) => {
        console.error(e);
        process.exit(1);
    })
    .finally(() => fs.rmSync(tmp, { recursive: true, force: true }));
