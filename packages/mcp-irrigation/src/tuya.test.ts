// Un appareil qui accepte la connexion sans jamais répondre ne doit pas la garder ouverte.
import assert from 'assert';
import net from 'net';
import { connectTuya } from './tuya';

async function run() {
    let opened = 0;
    let closed = 0;
    const server = net.createServer((s) => {
        opened++;
        s.on('error', () => undefined);
        s.on('close', () => closed++);
        s.resume();
    });
    const ip = '127.0.0.77';
    await new Promise<void>((r) => server.listen(6668, ip, r));
    await assert.rejects(
        () =>
            connectTuya(
                { id: 'x', key: '0123456789abcdef', ip, version: '3.5' },
                300,
            ),
        /trop longue/,
    );
    const end = Date.now() + 1500;
    while (!closed && Date.now() < end)
        await new Promise((r) => setTimeout(r, 20));
    assert.deepStrictEqual(
        [opened, closed],
        [1, 1],
        'connexion gardée ouverte',
    );
}

run()
    .then(() => {
        console.log('connectTuya : OK');
        process.exit(0);
    })
    .catch((e) => {
        console.error(e);
        process.exit(1);
    });
