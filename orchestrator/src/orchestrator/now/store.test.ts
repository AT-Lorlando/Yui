import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-now-'));
process.env.YUI_DATA_DIR = tmp;
const file = path.join(tmp, 'config', 'now.json');

const store = require('./store') as typeof import('./store');
const { NOW_MAX } = require('./model') as typeof import('./model');

const at = (ymd: string) => new Date(`${ymd}T10:00:00`);
const DAY = at('2026-12-26');

function run(): void {
    assert.deepStrictEqual(store.readNow(DAY), []);
    assert.strictEqual(fs.existsSync(file), false);

    const a = store.saveNow({ title: 'Mission Alpha' }, DAY);
    assert.match(a.id, /^now-[0-9a-f]{8}$/);
    assert.deepStrictEqual(store.readNow(DAY), [a]);

    // Même titre (casse et accents ignorés) : mis à jour, pas doublé.
    const b = store.saveNow(
        { title: 'mission ALPHA', note: 'deux jours par semaine' },
        at('2026-12-27'),
    );
    assert.strictEqual(b.id, a.id);
    assert.strictEqual(b.createdAt, a.createdAt);
    assert.deepStrictEqual(store.readNow(DAY), [b]);

    const c = store.saveNow({ title: 'Été', until: '2026-12-28' }, DAY);
    assert.strictEqual(
        store.saveNow({ title: 'ete', until: '2026-12-28' }, DAY).id,
        c.id,
    );
    // Terminé : plus lu, et retiré du fichier à la prochaine écriture.
    assert.deepStrictEqual(
        store.readNow(at('2026-12-29')).map((x) => x.id),
        [a.id],
    );
    const d = store.updateNow(
        a.id,
        { title: 'Mission Bêta', until: '2027-01-31' },
        at('2026-12-29'),
    );
    assert.strictEqual(d?.id, a.id);
    assert.strictEqual(d?.note, null);
    assert.strictEqual(d?.createdAt, a.createdAt);
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).length, 1);

    // Un titre déjà pris par un autre contexte se refuse, il n'écrase rien.
    store.saveNow({ title: 'Vacances' }, at('2026-12-29'));
    assert.throws(
        () => store.updateNow(a.id, { title: 'VACANCES' }, at('2026-12-29')),
        /déjà/,
    );
    assert.strictEqual(store.updateNow('now-absent', { title: 'X' }), null);

    assert.strictEqual(store.removeNow('now-absent'), false);
    assert.strictEqual(store.removeNow(a.id), true);
    assert.deepStrictEqual(
        store.readNow(at('2026-12-29')).map((x) => x.title),
        ['Vacances'],
    );

    for (let i = 1; i < NOW_MAX; i++)
        store.saveNow({ title: `Contexte ${i}` }, DAY);
    assert.throws(() => store.saveNow({ title: 'De trop' }, DAY), /12/);
    // Mettre à jour reste possible quand la liste est pleine.
    store.saveNow({ title: 'Vacances', note: 'ski' }, DAY);
    assert.strictEqual(store.readNow(DAY).length, NOW_MAX);

    // Fichier abîmé : rien n'est lu, rien n'est écrasé.
    fs.writeFileSync(file, '[{"title":"Secret"');
    assert.deepStrictEqual(store.readNow(DAY), []);
    assert.throws(
        () => store.saveNow({ title: 'X' }, DAY),
        (e: Error) =>
            e instanceof store.NowFileError && !/Secret/.test(e.message),
    );
    assert.throws(() => store.removeNow(a.id), store.NowFileError);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '[{"title":"Secret"');

    // Une entrée invalide n'emporte pas les autres.
    fs.writeFileSync(
        file,
        JSON.stringify([
            { id: 'now-1', title: 'Bon', createdAt: 1 },
            { id: 'now-2' },
            null,
        ]),
    );
    assert.deepStrictEqual(store.readNow(DAY), [
        { id: 'now-1', title: 'Bon', note: null, until: null, createdAt: 1 },
    ]);

    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('now/store.test.ts ok');
}
run();
