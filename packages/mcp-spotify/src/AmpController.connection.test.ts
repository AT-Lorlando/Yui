import assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// dataPath() est résolu au chargement du module : poser YUI_DATA_DIR avant.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-amp-'));
fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
fs.writeFileSync(
    path.join(dir, 'config', 'broadlink-codes.json'),
    JSON.stringify({ marantz_amp: { power_toggle: 'deadbeef' } }),
);
process.env.YUI_DATA_DIR = dir;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { AmpController } = require('./AmpController');

const stateFile = path.join(dir, 'state', 'amp-state.json');
const setState = (s: string) =>
    fs.writeFileSync(stateFile, JSON.stringify({ marantz_amp: s }));
const readState = () =>
    JSON.parse(fs.readFileSync(stateFile, 'utf-8')).marantz_amp;

type Send = () => Promise<void>;

// Chaque connexion rend un boîtier neuf, qui répond selon `sends[i]`.
function controller(sends: Send[], auths: Send[] = []) {
    const boxes: { sent: string[]; closed: boolean }[] = [];
    const amp = new AmpController('10.0.0.1', {
        replyTimeoutMs: 40,
        find: async () => {
            const i = boxes.length;
            const box = { sent: [] as string[], closed: false };
            boxes.push(box);
            return {
                auth: auths[i] ?? (async () => undefined),
                sendData: (code: string) => {
                    box.sent.push(code);
                    return sends[i]();
                },
                socket: { close: () => (box.closed = true) },
            };
        },
    });
    return { amp, boxes };
}
const ok: Send = async () => undefined;
const silent: Send = () => new Promise(() => undefined);
const refused: Send = async () => {
    throw new Error('65529');
};

async function run() {
    // Boîtier redémarré : il refuse l'ancienne session, donc rien n'a été
    // émis → on se reconnecte et on renvoie, une seule fois.
    setState('off');
    const stale = controller([refused, ok]);
    await stale.amp.ensureOn();
    assert.strictEqual(stale.boxes.length, 2);
    assert.strictEqual(stale.boxes[0].closed, true, 'ancienne prise fermée');
    assert.strictEqual(stale.boxes[1].sent.length, 1);
    assert.strictEqual(readState(), 'on');

    // Refus persistant : l'erreur remonte, l'état ne ment pas.
    setState('off');
    const broken = controller([refused, refused, ok]);
    await assert.rejects(broken.amp.ensureOn(), /65529/);
    assert.strictEqual(broken.boxes.length, 2);
    assert.strictEqual(readState(), 'off');

    // Sans réponse : erreur au bout du délai, et PAS de renvoi (l'infrarouge
    // est peut-être parti, un second « bascule » annulerait le premier).
    setState('off');
    const mute = controller([silent, ok]);
    await assert.rejects(mute.amp.ensureOn(), /pas de réponse/);
    assert.strictEqual(mute.boxes.length, 1);
    assert.strictEqual(readState(), 'off');
    // La file n'est pas bloquée : la commande suivante repart à neuf.
    await mute.amp.ensureOn();
    assert.strictEqual(mute.boxes.length, 2);
    assert.strictEqual(readState(), 'on');

    // Authentification muette : même garde-fou.
    setState('off');
    const noAuth = controller([ok, ok], [silent]);
    await assert.rejects(noAuth.amp.ensureOn(), /pas de réponse/);
    assert.strictEqual(noAuth.boxes[0].closed, true);
    await noAuth.amp.ensureOn();
    assert.strictEqual(readState(), 'on');

    // Introuvable ou verrouillé : une seule recherche, l'erreur telle quelle.
    setState('off');
    let searches = 0;
    const absent = new AmpController('10.0.0.1', {
        find: async () => {
            searches++;
            throw new Error('verrouillé');
        },
    });
    await assert.rejects(absent.ensureOn(), /verrouillé/);
    assert.strictEqual(searches, 1);

    fs.rmSync(dir, { recursive: true, force: true });
    console.log('All AmpController connection tests passed');
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});
