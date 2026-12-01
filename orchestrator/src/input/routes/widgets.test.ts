import assert from 'assert';
import express from 'express';
import http from 'http';
import { widgetRoutes } from './widgets';
import {
    createWidgetSummaryProvider,
    setWidgetSummaryProvider,
} from '../../orchestrator/widgets/provider';

const requireAuth = (req: any, res: any, next: any) =>
    req.headers.authorization === 'Bearer t'
        ? next()
        : res.status(401).json({ error: 'unauthorized' });

async function run(): Promise<void> {
    const app = express();
    app.use('/', widgetRoutes(requireAuth));
    // Un endpoint public déclaré après : ne doit pas être 401-é par le router.
    app.get('/public', (_req, res) => res.json({ ok: true }));
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as any).port;
    const get = (p: string, auth = true) =>
        fetch(`http://127.0.0.1:${port}${p}`, {
            headers: auth ? { Authorization: 'Bearer t' } : {},
        });
    try {
        assert.strictEqual((await get('/widgets/summary', false)).status, 401);
        assert.strictEqual((await get('/public', false)).status, 200);

        setWidgetSummaryProvider(null);
        assert.strictEqual((await get('/widgets/summary')).status, 503);

        setWidgetSummaryProvider(
            createWidgetSummaryProvider(
                {
                    callTool: async (name) => {
                        if (name === 'list_doors')
                            return [
                                { id: 3, state: { stateName: 'unlocked' } },
                            ];
                        throw new Error('KO');
                    },
                    presenceState: () => 'home',
                },
                { deadlineMs: 50 },
            ),
        );
        const res = await get('/widgets/summary');
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.headers.get('cache-control'), 'no-store');
        const body = (await res.json()) as any;
        assert.deepStrictEqual(body.door, {
            id: 3,
            name: null,
            state: 'unlocked',
        });
        assert.deepStrictEqual(body.presence, { state: 'home' });
        assert.strictEqual(
            body.lights,
            null,
            'source en échec → null, pas 500',
        );
        assert.strictEqual(body.weather, null);
        assert.strictEqual(body.days, null);
        assert.strictEqual(typeof body.generatedAt, 'string');

        setWidgetSummaryProvider(async () => {
            throw new Error('bug');
        });
        assert.strictEqual((await get('/widgets/summary')).status, 500);
    } finally {
        setWidgetSummaryProvider(null);
        server.close();
    }
    console.log('routes/widgets.test.ts OK');
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});
