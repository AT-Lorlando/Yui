import assert from 'assert';
import express from 'express';
import http from 'http';
import { techoRoutes } from './techo';

const requireAuth = (req: any, res: any, next: any) =>
    req.headers.authorization === 'Bearer t'
        ? next()
        : res.status(401).json({ error: 'unauthorized' });

/** Faux Techō : répond ce qu'on lui dit, note ce qu'il reçoit. */
let reply = { status: 200, body: {} as unknown };
const seen: string[] = [];

async function run(): Promise<void> {
    const techo = http.createServer((req, res) => {
        seen.push(`${req.method} ${req.url}`);
        res.writeHead(reply.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(reply.body));
    });
    await new Promise<void>((r) => techo.listen(0, r));
    process.env.TECHO_API_URL = `http://127.0.0.1:${
        (techo.address() as any).port
    }/api/v1`;
    process.env.TECHO_API_TOKEN = 'x';

    const app = express();
    app.use(express.json());
    app.use('/', techoRoutes(requireAuth));
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as any).port;
    const complete = async (auth = true) => {
        const r = await fetch(
            `http://127.0.0.1:${port}/techo/cards/c1/complete`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(auth ? { Authorization: 'Bearer t' } : {}),
                },
                body: '{"done":true}',
            },
        );
        return { status: r.status, body: (await r.json()) as any };
    };
    try {
        assert.strictEqual((await complete(false)).status, 401);
        assert.deepStrictEqual(seen, []);

        // Tâche supprimée entre-temps : introuvable, pas une panne de Techō.
        reply = { status: 404, body: { error: { message: 'Not found' } } };
        const gone = await complete();
        assert.strictEqual(gone.status, 404);
        assert.strictEqual(gone.body.error, 'Tâche introuvable dans Techō');
        assert.deepStrictEqual(seen, ['POST /api/v1/cards/c1/complete']);

        reply = { status: 500, body: {} };
        assert.strictEqual((await complete()).status, 502);

        delete process.env.TECHO_API_TOKEN;
        assert.strictEqual((await complete()).status, 503);
    } finally {
        server.close();
        techo.close();
    }
    console.log('techo.test.ts ok');
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});
