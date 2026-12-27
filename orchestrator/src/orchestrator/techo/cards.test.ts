import assert from 'assert';
import {
    createCard,
    deleteCard,
    fetchCard,
    fetchCards,
    formatTasksForLlm,
    isTask,
    isUrgent,
    parseCard,
    sortTasks,
    techoCardUrl,
    techoWebUrl,
    updateCard,
    type TechoCard,
} from './cards';

const env = {
    TECHO_API_URL: 'https://techo.test/api/v1',
    TECHO_API_TOKEN: 'tok',
} as NodeJS.ProcessEnv;

const raw = (over: Record<string, unknown> = {}) => ({
    id: 'c1',
    listId: null,
    list: null,
    title: 'Rendre le devis',
    body: 'à Michel',
    text: 'Rendre le devis\nà Michel',
    tags: ['pro'],
    state: 'open',
    dueDate: '2026-12-28',
    dueTime: '14:30',
    doneAt: null,
    createdAt: '2026-12-20T10:00:00.000+01:00',
    updatedAt: '2026-12-20T10:00:00.000+01:00',
    ...over,
});
const card = (over: Record<string, unknown> = {}): TechoCard =>
    parseCard(raw(over))!;

type Reply = { status: number; body?: unknown };
/** Faux Techō : `routes[« MÉTHODE chemin »]`, tout le reste en 500. */
function fake(routes: Record<string, Reply>) {
    const calls: Array<{ key: string; body: any }> = [];
    const impl = (async (url: string, init: RequestInit = {}) => {
        const key = `${init.method ?? 'GET'} ${url.replace(
            'https://techo.test/api/v1',
            '',
        )}`;
        calls.push({
            key,
            body: init.body ? JSON.parse(String(init.body)) : null,
        });
        const r = routes[key] ?? { status: 500, body: {} };
        return new Response(
            r.body === undefined ? null : JSON.stringify(r.body),
            { status: r.status },
        );
    }) as unknown as typeof fetch;
    return { impl, calls };
}

async function run(): Promise<void> {
    assert.deepStrictEqual(card(), {
        id: 'c1',
        title: 'Rendre le devis',
        body: 'à Michel',
        tags: ['pro'],
        list: null,
        dueDate: '2026-12-28',
        dueTime: '14:30',
        state: 'open',
        doneAt: null,
        createdAt: Date.parse('2026-12-20T10:00:00.000+01:00'),
    });
    // Une carte sans date reste une carte (contrairement aux échéances).
    assert.strictEqual(card({ dueDate: null, dueTime: null }).dueDate, null);
    assert.strictEqual(parseCard({ title: 'sans id' }), null);
    assert.strictEqual(parseCard(null), null);
    assert.strictEqual(isUrgent(card({ tags: ['Urgent'] })), true);
    assert.strictEqual(isUrgent(card()), false);

    // Une liste (courses…) n'est pas une pile de tâches : seules ses cartes
    // datées ou urgentes en sont.
    const inList = { list: 'courses', dueDate: null, dueTime: null };
    assert.strictEqual(isTask(card({ dueDate: null })), true);
    assert.strictEqual(isTask(card(inList)), false);
    assert.strictEqual(isTask(card({ ...inList, tags: ['urgent'] })), true);
    assert.strictEqual(isTask(card({ list: 'courses' })), true);

    assert.strictEqual(techoWebUrl(env), 'https://techo.test/');
    assert.strictEqual(techoCardUrl('c 1', env), 'https://techo.test/c/c%201');
    assert.strictEqual(
        techoWebUrl({ ...env, TECHO_API_URL: 'http://10.0.0.5:3333/v1/' }),
        'http://10.0.0.5:3333/',
    );
    assert.strictEqual(techoWebUrl({} as NodeJS.ProcessEnv), null);

    // Mur + listes actives, en une fois.
    const all = fake({
        'GET /lists': {
            status: 200,
            body: [{ slug: 'travaux' }, { slug: null }],
        },
        'GET /cards?list=wall&state=all': {
            status: 200,
            body: [raw(), { nope: 1 }],
        },
        'GET /cards?list=travaux&state=all': {
            status: 200,
            body: [raw({ id: 'c2', list: 'travaux' })],
        },
    });
    const got = await fetchCards('all', all.impl, env);
    assert.ok(got.ok);
    assert.deepStrictEqual(got.ok && got.value.map((c) => [c.id, c.list]), [
        ['c1', null],
        ['c2', 'travaux'],
    ]);

    // Une liste illisible : tout est illisible, pour ne jamais faire passer
    // ses tâches pour faites ou supprimées.
    const half = fake({
        'GET /lists': { status: 200, body: [{ slug: 'travaux' }] },
        'GET /cards?list=wall&state=open': { status: 200, body: [raw()] },
    });
    const bad = await fetchCards('open', half.impl, env);
    assert.ok(!bad.ok && bad.reason === 'error');
    const off = await fetchCards('open', half.impl, {} as NodeJS.ProcessEnv);
    assert.ok(!off.ok && off.reason === 'off');

    // Carte inconnue ou supprimée : `missing`, distinct d'une panne.
    const none = fake({ 'GET /cards/zz': { status: 404, body: {} } });
    const nf = await fetchCard('zz', none.impl, env);
    assert.ok(!nf.ok && nf.reason === 'missing');

    const made = fake({ 'POST /cards': { status: 201, body: raw() } });
    const c = await createCard(
        {
            title: 'Rendre le devis',
            tags: ['urgent'],
            dueDate: '2026-12-28',
            originRef: 'yui:x',
        },
        made.impl,
        env,
    );
    assert.ok(c.ok && c.value.id === 'c1');
    assert.deepStrictEqual(made.calls[0].body, {
        title: 'Rendre le devis',
        tags: ['urgent'],
        dueDate: '2026-12-28',
        originRef: 'yui:x',
    });

    const patched = fake({
        'PATCH /cards/c1': { status: 200, body: raw({ dueDate: null }) },
    });
    const u = await updateCard('c1', { dueDate: null }, patched.impl, env);
    assert.ok(u.ok && u.value.dueDate === null);
    assert.deepStrictEqual(patched.calls[0].body, { dueDate: null });

    // 204 sans corps : un succès.
    const del = fake({ 'DELETE /cards/c1': { status: 204 } });
    assert.deepStrictEqual(await deleteCard('c1', del.impl, env), {
        ok: true,
        value: null,
    });

    // Réponse 200 inexploitable à une écriture : une erreur, pas un silence.
    const weird = fake({ 'POST /cards': { status: 201, body: {} } });
    const w = await createCard({ title: 'X' }, weird.impl, env);
    assert.ok(!w.ok && w.reason === 'error');

    // En retard, urgent, daté, puis sans date (le plus récent d'abord).
    const today = '2026-12-26';
    const mix = [
        card({ id: 'vieux', dueDate: null, dueTime: null }),
        card({
            id: 'neuf',
            dueDate: null,
            dueTime: null,
            createdAt: '2026-12-25T10:00:00Z',
        }),
        card({ id: 'mardi' }),
        card({ id: 'urgent', dueDate: null, dueTime: null, tags: ['urgent'] }),
        card({ id: 'retard', dueDate: '2026-12-23', dueTime: null }),
        card({ id: 'ce-soir', dueDate: today, dueTime: '18:00' }),
        card({ id: 'ce-jour', dueDate: today, dueTime: null }),
    ];
    assert.deepStrictEqual(
        sortTasks(mix, today).map((x) => x.id),
        ['retard', 'urgent', 'ce-soir', 'ce-jour', 'mardi', 'neuf', 'vieux'],
    );
    const text = formatTasksForLlm(mix, today);
    assert.match(text, /en retard de 3 jours.*\(id retard\)/);
    assert.match(text, /urgent.*\(id urgent\)/);
    assert.match(text, /aujourd'hui à 18:00 \(id ce-soir\)/);
    assert.match(text, /sans date \(id vieux\)/);
    assert.match(formatTasksForLlm([], today), /Aucune tâche/);

    console.log('techo/cards.test.ts ok');
}
run().catch((e) => {
    console.error(e);
    process.exit(1);
});
