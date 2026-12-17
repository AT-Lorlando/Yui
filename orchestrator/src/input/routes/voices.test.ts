import assert from 'assert';
import express from 'express';
import http from 'http';
import { voiceRoutes } from './voice';
import { ttsServerUrl } from '../ttsClient';

process.on('unhandledRejection', () => {
    console.error('unhandled rejection');
    process.exit(1);
});

const requireAuth = (req: any, res: any, next: any) =>
    req.headers.authorization === 'Bearer t'
        ? next()
        : res.status(401).json({ error: 'unauthorized' });

interface Call {
    url: string;
    method: string;
    body: string;
    type: string;
}

async function run(): Promise<void> {
    const fallback = 'http://localhost:18770/tts';
    assert.equal(ttsServerUrl(undefined), fallback);
    assert.equal(ttsServerUrl(''), fallback, 'TTS_SERVER_URL= vide en prod');
    assert.equal(ttsServerUrl('  '), fallback);
    assert.equal(
        ttsServerUrl('http://10.0.0.5:18770/tts'),
        'http://10.0.0.5:18770/tts',
    );

    const calls: Call[] = [];
    let reply: () => Response = () =>
        new Response(JSON.stringify({ current: 'estelle' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        });
    const fetchImpl: typeof fetch = async (url: any, init: any) => {
        const body = init?.body;
        calls.push({
            url: String(url),
            method: String(init?.method ?? 'GET'),
            body:
                body instanceof Uint8Array
                    ? Buffer.from(body).toString()
                    : String(body ?? ''),
            type: String(init?.headers?.['Content-Type'] ?? ''),
        });
        return reply();
    };
    const app = express();
    app.use(express.json());
    app.use(
        '/voice',
        voiceRoutes(requireAuth as any, {
            fetchImpl,
            engineUrl: 'http://engine:1',
        }),
    );
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${(server.address() as any).port}/voice`;
    const auth = { Authorization: 'Bearer t' };

    let r = await fetch(`${base}/voices`);
    assert.strictEqual(r.status, 401, 'sans Bearer → 401');

    r = await fetch(`${base}/voices`, { headers: auth });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(await r.json(), { current: 'estelle' });
    assert.deepStrictEqual(calls.at(-1), {
        url: 'http://engine:1/voices',
        method: 'GET',
        body: '',
        type: '',
    });

    r = await fetch(`${base}/voices/current`, {
        method: 'PUT',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ voice: 'ma_voix' }),
    });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(calls.at(-1)!.url, 'http://engine:1/voices/current');
    assert.strictEqual(calls.at(-1)!.method, 'PUT');
    assert.deepStrictEqual(JSON.parse(calls.at(-1)!.body), {
        voice: 'ma_voix',
    });

    // Création : le corps audio est relayé tel quel, quel que soit son type.
    reply = () =>
        new Response(JSON.stringify({ voice: 'ma_voix', seconds: 21 }), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
        });
    r = await fetch(`${base}/voices/ma_voix`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'audio/webm;codecs=opus' },
        body: new TextEncoder().encode('webm-bytes'),
    });
    assert.strictEqual(r.status, 201);
    assert.deepStrictEqual(calls.at(-1), {
        url: 'http://engine:1/voices/ma_voix',
        method: 'POST',
        body: 'webm-bytes',
        type: 'application/octet-stream',
    });

    // Le nom est encodé : il ne sort jamais du chemin /voices/<nom>.
    await fetch(`${base}/voices/a%2F..%2Fb`, {
        method: 'POST',
        headers: auth,
        body: new TextEncoder().encode('x'),
    });
    assert.strictEqual(calls.at(-1)!.url, 'http://engine:1/voices/a%2F..%2Fb');

    // Erreur du moteur : statut et message relayés.
    reply = () =>
        new Response(
            JSON.stringify({ error: 'trop court', code: 'too_short' }),
            { status: 422, headers: { 'Content-Type': 'application/json' } },
        );
    r = await fetch(`${base}/voices/ma_voix`, {
        method: 'POST',
        headers: auth,
        body: new TextEncoder().encode('x'),
    });
    assert.strictEqual(r.status, 422);
    assert.deepStrictEqual(await r.json(), {
        error: 'trop court',
        code: 'too_short',
    });

    // Extrait : audio relayé, jamais mis en cache.
    reply = () =>
        new Response(new TextEncoder().encode('RIFFwav'), {
            status: 200,
            headers: { 'Content-Type': 'audio/wav' },
        });
    r = await fetch(`${base}/voices/ma_voix/sample`, { headers: auth });
    assert.strictEqual(r.headers.get('content-type'), 'audio/wav');
    assert.strictEqual(r.headers.get('cache-control'), 'no-store');
    assert.strictEqual(
        Buffer.from(await r.arrayBuffer()).toString(),
        'RIFFwav',
    );

    reply = () => new Response(null, { status: 204 });
    r = await fetch(`${base}/voices/ma_voix`, {
        method: 'DELETE',
        headers: auth,
    });
    assert.strictEqual(r.status, 204);
    assert.strictEqual(calls.at(-1)!.method, 'DELETE');

    // XTTS (moteur de secours) ne connaît pas /voices : 404 HTML.
    reply = () =>
        new Response('<html>404</html>', {
            status: 404,
            headers: { 'Content-Type': 'text/html' },
        });
    r = await fetch(`${base}/voices`, { headers: auth });
    assert.strictEqual(r.status, 501);
    assert.strictEqual((await r.json()).code, 'unsupported');

    reply = () => {
        throw new TypeError('fetch failed');
    };
    r = await fetch(`${base}/voices`, { headers: auth });
    assert.strictEqual(r.status, 503);
    assert.strictEqual((await r.json()).code, 'engine_down');

    server.close();
    console.log('voices routes: ok');
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});
