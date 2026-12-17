// POST /chime (sonneries de minuteur, appelé par mcp-timer sans auth) :
// l'URL part au serveur vocal (POST /play), qui la joue sur la sortie
// principale — le Pi en mode satellite, l'enceinte Cast sinon.
import assert from 'assert';
import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-misc-routes-'));
process.env.YUI_DATA_DIR = tmp;
fs.mkdirSync(path.join(tmp, 'config'), { recursive: true });

const received: { path: string; body: any }[] = [];
const voice = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
        received.push({ path: req.url ?? '', body: JSON.parse(raw || '{}') });
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
    });
});

const requireAuth = (_req: any, res: any) =>
    res.status(401).json({ error: 'unauthorized' });

async function run(): Promise<void> {
    await new Promise<void>((r) => voice.listen(0, '127.0.0.1', r));
    const voicePort = (voice.address() as any).port;
    process.env.SPEAK_PIPELINE_URL = `http://127.0.0.1:${voicePort}/speak`;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { miscRoutes } = require('./misc');

    const app = express();
    app.use(express.json());
    app.use('/', miscRoutes(requireAuth));
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as any).port;
    const chime = async (body: unknown) =>
        (await (
            await fetch(`http://127.0.0.1:${port}/chime`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            })
        ).json()) as any;

    const url = 'http://10.0.0.101:10001/ringtones/bip.mp3';
    try {
        assert.deepStrictEqual(await chime({ url }), { ok: true });
        assert.deepStrictEqual(received, [{ path: '/play', body: { url } }]);

        assert.deepStrictEqual(await chime({}), { ok: false });
        // Rien d'autre que les sonneries : pas de relais vers n'importe quelle URL
        for (const bad of [
            'http://169.254.169.254/latest/meta-data',
            'http://10.0.0.101:10001/api/secrets',
            'file:///etc/passwd',
            'pas une url',
        ]) {
            assert.deepStrictEqual(
                await chime({ url: bad }),
                { ok: false },
                bad,
            );
        }
        assert.strictEqual(received.length, 1);

        await new Promise((r) => voice.close(r));
        assert.deepStrictEqual(await chime({ url }), { ok: false });
    } finally {
        server.close();
        voice.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    console.log('misc routes (/chime): ok');
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});
