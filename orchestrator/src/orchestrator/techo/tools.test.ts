import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-techo-tools-'));
process.env.YUI_DATA_DIR = tmp;
process.env.TECHO_API_URL = 'http://techo.test/v1';
process.env.TECHO_API_TOKEN = 'tok';

const { default: Logger } =
    require('../../logger') as typeof import('../../logger');
const { getVirtualTools, handleVirtualTool } =
    require('../virtualTools') as typeof import('../virtualTools');
const { addDays, localYmd } =
    require('../schedule/dayPlan') as typeof import('../schedule/dayPlan');

const logged: string[] = [];
for (const level of ['debug', 'info', 'warn', 'error'] as const)
    (Logger as any)[level] = (...a: unknown[]) => {
        logged.push(a.map((x) => JSON.stringify(x)).join(' '));
        return Logger;
    };

const today = localYmd(new Date());
const tomorrow = addDays(today, 1);
const card = {
    id: 'c1',
    title: 'Appeler Michel',
    body: '',
    tags: ['pro', 'urgent'],
    list: null,
    state: 'open',
    dueDate: tomorrow,
    dueTime: '10:00',
    createdAt: '2026-12-20T10:00:00Z',
};

let calls: Array<{ key: string; body: any }> = [];
let down = false;
globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace(
        'http://techo.test/v1',
        '',
    )}`;
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ key, body });
    if (down) throw new Error('ECONNREFUSED');
    if (key === 'GET /lists') return Response.json([]);
    if (key.startsWith('GET /cards?')) return Response.json([card]);
    if (key.includes('/zz')) return Response.json({}, { status: 404 });
    if (key === 'GET /cards/c1') return Response.json(card);
    return Response.json({ ...card, ...body });
}) as unknown as typeof fetch;

const call = async (name: string, args: unknown): Promise<string> => {
    calls = [];
    const r = await handleVirtualTool({
        id: 'c',
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
    } as any);
    return r?.content ?? '';
};
const writes = () => calls.filter((c) => !c.key.startsWith('GET'));

async function run(): Promise<void> {
    const tools = getVirtualTools();
    for (const n of [
        'techo_list',
        'techo_due',
        'techo_add',
        'techo_update',
        'techo_complete',
    ])
        assert.strictEqual(
            tools.filter((t) => t.function.name === n).length,
            1,
            `${n} exposé une fois au LLM`,
        );

    assert.match(await call('techo_list', {}), /Appeler Michel.*\(id c1\)/);

    // « Rappelle-moi demain à 10h d'appeler Michel, c'est urgent »
    assert.match(
        await call('techo_add', {
            title: '  Appeler\nMichel ',
            note: 'au sujet du devis',
            date: tomorrow,
            time: '10:00',
            urgent: true,
        }),
        /Ajouté dans Techō : Appeler Michel, demain à 10:00/,
    );
    assert.deepStrictEqual(writes(), [
        {
            key: 'POST /cards',
            body: {
                title: 'Appeler Michel',
                body: 'au sujet du devis',
                tags: ['urgent'],
                dueDate: tomorrow,
                dueTime: '10:00',
            },
        },
    ]);
    // Sans date : rien d'inventé.
    await call('techo_add', { title: 'Trier la cave' });
    assert.deepStrictEqual(writes()[0].body, { title: 'Trier la cave' });

    for (const [args, why] of [
        [{ title: ' ' }, /manquant/],
        [{ title: 'x'.repeat(201) }, /200/],
        [{ title: 'X', date: '2020-01-01' }, /passée/],
        [{ title: 'X', date: '2027-02-31' }, /invalide/],
        [{ title: 'X', date: tomorrow, time: '10h' }, /HH:MM/],
        [{ title: 'X', date: today, time: '00:00' }, /passée/],
    ] as const) {
        assert.match(await call('techo_add', args), why, JSON.stringify(args));
        assert.deepStrictEqual(writes(), [], 'rien ne part vers Techō');
    }

    // « Rappelle-moi à minuit » : la prochaine fois qu'il sera cette heure.
    await call('techo_add', { title: 'X', time: '00:00' });
    assert.deepStrictEqual(writes()[0].body, {
        title: 'X',
        dueDate: tomorrow,
        dueTime: '00:00',
    });

    // Modifier : seulement ce qui est donné ; l'urgence garde les étiquettes.
    assert.match(
        await call('techo_update', { id: 'c1', date: today, time: '' }),
        /Modifié/,
    );
    assert.deepStrictEqual(writes(), [
        { key: 'PATCH /cards/c1', body: { dueDate: today, dueTime: null } },
    ]);
    await call('techo_update', { id: 'c1', urgent: false });
    assert.deepStrictEqual(writes()[0].body, { tags: ['pro'] });
    await call('techo_update', { id: 'c1', date: '' });
    assert.deepStrictEqual(writes()[0].body, { dueDate: null });
    // Changer l'heure seule : la date en place sert, et compte pour « passé ».
    await call('techo_update', { id: 'c1', time: '18:30' });
    assert.deepStrictEqual(writes()[0].body, { dueTime: '18:30' });

    assert.match(await call('techo_update', { id: 'c1' }), /Rien à modifier/);
    assert.match(await call('techo_update', { title: 'X' }), /id/);
    assert.match(
        await call('techo_update', { id: 'zz', title: 'X' }),
        /introuvable/i,
    );

    assert.match(await call('techo_complete', { id: 'c1' }), /coché/);

    down = true;
    assert.match(await call('techo_list', {}), /injoignable/);
    assert.match(await call('techo_add', { title: 'X' }), /injoignable/);

    // Titres et notes sont personnels : jamais dans le journal.
    assert.ok(logged.some((l) => l.includes('techo_add')));
    assert.ok(
        !logged.some((l) => /Michel|devis|cave/.test(l)),
        logged.join('\n'),
    );

    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('techo/tools.test.ts ok');
}
run().catch((e) => {
    console.error(e);
    process.exit(1);
});
