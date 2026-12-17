import assert from 'assert';
import * as dgram from 'dgram';
import { findBroadlink, BROADLINK_LOCKED_HINT } from './broadlinkDirect';

// Faux boîtier : répond au « hello » comme un RM4 Pro, en unicast uniquement.
function fakeBox(opts: { locked?: boolean; ignoreFirst?: number } = {}) {
    const sock = dgram.createSocket('udp4');
    const hellos: Buffer[] = [];
    sock.on('message', (msg, from) => {
        hellos.push(msg);
        if (hellos.length <= (opts.ignoreFirst ?? 0)) return;
        const r = Buffer.alloc(0x80);
        r.writeUInt16LE(0x520b, 0x34);
        Buffer.from([0xb8, 0x67, 0x7d, 0x00, 0x00, 0x01]).copy(r, 0x3a);
        r[0x7f] = opts.locked ? 1 : 0;
        sock.send(r, from.port, from.address);
    });
    return new Promise<{ port: number; hellos: Buffer[]; close: () => void }>(
        (resolve) =>
            sock.bind(0, '127.0.0.1', () =>
                resolve({
                    port: sock.address().port,
                    hellos,
                    close: () => sock.close(),
                }),
            ),
    );
}

async function run() {
    // Interroge l'adresse elle-même : marche d'un réseau à l'autre, là où
    // l'annonce générale de la librairie s'arrête au réseau local.
    const box = await fakeBox();
    const d: any = await findBroadlink('127.0.0.1', { port: box.port });
    assert.strictEqual(d.model, 'RM4 pro');
    assert.strictEqual(typeof d.sendData, 'function');
    assert.strictEqual(d.host.address, '127.0.0.1');
    assert.strictEqual(d.host.port, box.port);
    assert.deepStrictEqual([...d.mac], [1, 0, 0, 0x7d, 0x67, 0xb8]);

    // Paquet conforme : commande 6, somme de contrôle juste.
    const hello = box.hellos[0];
    assert.strictEqual(hello.length, 0x30);
    assert.strictEqual(hello[0x26], 6);
    const sum = hello.readUInt16LE(0x20);
    const copy = Buffer.from(hello);
    copy.writeUInt16LE(0, 0x20);
    assert.strictEqual(
        copy.reduce((a, x) => a + x, 0xbeaf) & 0xffff,
        sum,
        'checksum',
    );
    box.close();
    d.socket.close();

    // UDP : un paquet perdu ne doit pas suffire à échouer.
    const flaky = await fakeBox({ ignoreFirst: 1 });
    const again: any = await findBroadlink('127.0.0.1', {
        port: flaky.port,
        timeoutMs: 100,
    });
    assert.strictEqual(again.model, 'RM4 pro');
    flaky.close();
    again.socket.close();

    // Verrouillé : l'erreur dit quoi faire.
    const locked = await fakeBox({ locked: true });
    await assert.rejects(
        findBroadlink('127.0.0.1', { port: locked.port }),
        (e: Error) => e.message.includes(BROADLINK_LOCKED_HINT),
    );
    locked.close();

    // Muet : erreur claire, sans attendre indéfiniment.
    const silent = await fakeBox({ ignoreFirst: 99 });
    await assert.rejects(
        findBroadlink('127.0.0.1', {
            port: silent.port,
            timeoutMs: 50,
            attempts: 2,
        }),
        /127\.0\.0\.1/,
    );
    assert.strictEqual(silent.hellos.length, 2);
    silent.close();

    console.log('All broadlinkDirect tests passed');
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});
