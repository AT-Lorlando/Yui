// /devices/doors/:id/lock|unlock : un échec du MCP (bridge injoignable, serrure
// qui refuse) répond 502 {error}, jamais un 200 que l'app prendrait pour un succès.
import assert from 'assert';
import express from 'express';
import http from 'http';
import { deviceRoutes } from './devices';

async function run() {
    let outcome: { result: unknown; isError: boolean } = {
        result: 'Porte : verrouillée',
        isError: false,
    };
    const calls: string[] = [];
    const app = express();
    app.use(express.json());
    app.use(
        '/devices',
        deviceRoutes(
            (_q: any, _r: any, next: any) => next(),
            async (tool) => {
                calls.push(`device:${tool}`);
                return 'Error: ne doit pas passer par ici';
            },
            {
                callWithStatus: async (name: string) => {
                    calls.push(`status:${name}`);
                    return outcome;
                },
            } as any,
        ),
    );
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${(server.address() as any).port}/devices`;
    const post = (p: string) => fetch(base + p, { method: 'POST' });
    try {
        const ok = await post('/doors/42/lock');
        assert.strictEqual(ok.status, 200);
        assert.strictEqual(await ok.json(), 'Porte : verrouillée');

        outcome = {
            result: "Error: La serrure n'a pas exécuté l'ordre",
            isError: true,
        };
        const lockKo = await post('/doors/42/lock');
        assert.strictEqual(lockKo.status, 502);
        assert.match(((await lockKo.json()) as any).error, /pas exécuté/);

        const unlockKo = await post('/doors/42/unlock');
        assert.strictEqual(unlockKo.status, 502);

        assert.deepStrictEqual(calls, [
            'status:lock_door',
            'status:lock_door',
            'status:unlock_door',
        ]);
        console.log('devices routes: ok');
    } finally {
        server.close();
    }
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});
