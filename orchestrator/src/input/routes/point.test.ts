import assert from 'assert';
import express from 'express';
import http from 'http';
import {
    PointActionError,
    PointNotFound,
    setPointService,
    type PointService,
} from '../../orchestrator/point/service';
import { pointRoutes } from './point';

const requireAuth = (req: any, res: any, next: any) =>
    req.headers.authorization === 'Bearer t'
        ? next()
        : res.status(401).json({ error: 'unauthorized' });

/** Faux service : note ses appels, échoue sur demande. */
const calls: unknown[][] = [];
let failure: Error | null = null;
const fake = Object.fromEntries(
    ['view', 'refresh', 'clear', 'setDone', 'decide', 'tell', 'undo'].map(
        (name) => [
            name,
            async (...args: unknown[]) => {
                calls.push([name, ...args]);
                if (failure) throw failure;
                return { at: null, name };
            },
        ],
    ),
) as unknown as PointService;

async function run(): Promise<void> {
    const app = express();
    app.use(express.json());
    app.use('/', pointRoutes(requireAuth));
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as any).port;
    const call = async (
        method: string,
        path: string,
        body: unknown = {},
        auth = true,
    ): Promise<{ status: number; body: any }> => {
        const r = await fetch(`http://127.0.0.1:${port}${path}`, {
            method,
            headers: {
                'Content-Type': 'application/json',
                ...(auth ? { Authorization: 'Bearer t' } : {}),
            },
            body: method === 'GET' ? undefined : JSON.stringify(body),
        });
        return { status: r.status, body: await r.json() };
    };
    const held = `held:${encodeURIComponent('koya:a/b')}`;
    const routes: Array<[string, string, unknown, unknown[]]> = [
        ['GET', '/point', {}, ['view']],
        ['POST', '/point', {}, ['refresh', { all: false }]],
        ['POST', '/point', { all: true }, ['refresh', { all: true }]],
        [
            'POST',
            '/point/clear',
            { at: 5, ids: ['task:a'] },
            ['clear', { at: 5, ids: ['task:a'] }],
        ],
        [
            'POST',
            `/point/items/${held}`,
            { done: true },
            ['setDone', 'held:koya:a/b', true],
        ],
        [
            'POST',
            '/point/suggestions/s1',
            { accept: false },
            ['decide', 's1', false],
        ],
        [
            'POST',
            '/point/tell',
            { text: ' Fait ', key: 'k' },
            ['tell', 'Fait', 'k'],
        ],
        ['POST', '/point/changes/c1/undo', {}, ['undo', 'c1']],
    ];
    try {
        for (const [m, p, body] of routes) {
            assert.strictEqual((await call(m, p, body, false)).status, 401, p);
            assert.strictEqual((await call(m, p, body)).status, 503, p);
        }
        assert.deepStrictEqual(calls, []);

        setPointService(fake);
        for (const [m, p, body, expected] of routes) {
            const r = await call(m, p, body);
            assert.deepStrictEqual(
                [r.status, r.body.name],
                [200, expected[0]],
                p,
            );
            assert.deepStrictEqual(calls.pop(), expected);
        }

        // Corps invalides : rien n'est demandé au service.
        for (const [p, body] of [
            [`/point/items/${held}`, {}],
            [`/point/items/${held}`, { done: 'oui' }],
            ['/point/suggestions/s1', { accept: 1 }],
            ['/point/clear', {}],
            ['/point/clear', { at: '5', ids: [] }],
            ['/point/clear', { at: 5 }],
            ['/point/clear', { at: 5, ids: [1] }],
            ['/point/tell', { key: 'k' }],
            ['/point/tell', { text: '  ', key: 'k' }],
            ['/point/tell', { text: 'x'.repeat(1001), key: 'k' }],
            ['/point/tell', { text: 'Fait' }],
            ['/point/tell', { text: 'Fait', key: '' }],
            ['/point/tell', { text: 'Fait', key: 'k'.repeat(65) }],
        ] as const) {
            const r = await call('POST', p, body);
            assert.strictEqual(r.status, 400, JSON.stringify(body));
            assert.ok(r.body.error);
        }
        assert.deepStrictEqual(calls, []);

        for (const [error, status, message] of [
            [new PointNotFound('Élément absent'), 404, 'Élément absent'],
            [
                new PointActionError('Techō injoignable', 502),
                502,
                'Techō injoignable',
            ],
            [new PointActionError('non configuré', 503), 503, 'non configuré'],
            [new PointActionError('déjà datée', 409), 409, 'déjà datée'],
            [new Error('détail interne'), 500, 'Point en échec'],
        ] as const) {
            failure = error;
            const r = await call('POST', '/point/changes/c1/undo');
            assert.deepStrictEqual([r.status, r.body.error], [status, message]);
        }
        console.log('point.test.ts ok');
    } finally {
        setPointService(null);
        server.close();
    }
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});
