import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-now-tools-'));
process.env.YUI_DATA_DIR = tmp;

const { default: Logger } = require('../logger') as typeof import('../logger');
const { getVirtualTools, handleVirtualTool } =
    require('./virtualTools') as typeof import('./virtualTools');
const { readNow } = require('./now/store') as typeof import('./now/store');

const logged: string[] = [];
for (const level of ['debug', 'info', 'warn', 'error'] as const)
    (Logger as any)[level] = (...a: unknown[]) => {
        logged.push(a.map((x) => JSON.stringify(x)).join(' '));
        return Logger;
    };

const call = async (name: string, args: unknown): Promise<string> => {
    const r = await handleVirtualTool({
        id: 'c',
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
    } as any);
    return r?.content ?? '';
};

async function run(): Promise<void> {
    const names = getVirtualTools().map((t) => t.function.name);
    for (const n of ['now_add', 'now_list', 'now_remove'])
        assert.ok(names.includes(n), `${n} doit être exposé au LLM`);

    assert.match(await call('now_list', {}), /vide/);

    assert.match(
        await call('now_add', {
            title: 'Mission Alpha',
            note: 'deux jours par semaine',
        }),
        /Noté : Mission Alpha/,
    );
    const [saved] = readNow();
    assert.strictEqual(saved.note, 'deux jours par semaine');
    const list = await call('now_list', {});
    assert.ok(list.includes(saved.id) && list.includes('Mission Alpha'));

    // Une erreur de saisie se dit, elle ne casse pas le tour.
    assert.match(await call('now_add', { title: '' }), /Titre manquant/);
    assert.match(
        await call('now_add', { title: 'X', until: '2020-01-01' }),
        /passée/,
    );

    // Retrait par id, ou par titre (ce que Jérémy dit).
    assert.match(await call('now_remove', { id: 'absent' }), /introuvable/i);
    assert.match(await call('now_remove', { id: 'mission alpha' }), /Retiré/);
    assert.deepStrictEqual(readNow(), []);

    // Fichier abîmé : illisible, pas « vide ».
    const file = path.join(tmp, 'config', 'now.json');
    fs.writeFileSync(file, '[{"title": "Mission Alpha"');
    for (const [name, args] of [
        ['now_list', {}],
        ['now_remove', { id: 'x' }],
    ] as const) {
        const said = await call(name, args);
        assert.match(said, /illisible/, name);
        assert.ok(!said.includes('Mission Alpha'));
    }
    assert.strictEqual(
        fs.readFileSync(file, 'utf8'),
        '[{"title": "Mission Alpha"',
    );

    // Le contenu est personnel : jamais dans le journal.
    assert.ok(logged.some((l) => l.includes('now_add')));
    assert.ok(
        !logged.some((l) => /Mission Alpha|deux jours|mission alpha/.test(l)),
        logged.join('\n'),
    );

    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('nowTools.test.ts ok');
}
run().catch((e) => {
    console.error(e);
    process.exit(1);
});
