import assert from 'assert';
import {
    completeCard,
    fetchDueCards,
    formatDueForLlm,
    parseDueCard,
    techoConfig,
} from './client';

const env = {
    TECHO_API_URL: 'http://techo.test/v1/',
    TECHO_API_TOKEN: 'tok',
} as NodeJS.ProcessEnv;

assert.strictEqual(techoConfig({} as NodeJS.ProcessEnv), null);
assert.deepStrictEqual(techoConfig(env), {
    url: 'http://techo.test/v1',
    token: 'tok',
});

const card = {
    id: 'c1',
    title: 'Rendre le devis',
    text: 'Rendre le devis\nà Michel',
    tags: ['pro'],
    list: null,
    dueDate: '2026-12-12',
    dueTime: '14:30',
    state: 'open',
    overdueDays: 0,
    url: 'https://techo.home.arpa/c/c1',
    body: 'secret ignoré',
};
assert.deepStrictEqual(parseDueCard(card), {
    id: 'c1',
    title: 'Rendre le devis',
    text: 'Rendre le devis\nà Michel',
    tags: ['pro'],
    list: null,
    dueDate: '2026-12-12',
    dueTime: '14:30',
    state: 'open',
    overdueDays: 0,
    url: 'https://techo.home.arpa/c/c1',
});
assert.strictEqual(parseDueCard({ id: 'x', dueDate: 'demain' }), null);
assert.strictEqual(
    parseDueCard({ id: 'x', dueDate: '2026-12-12', dueTime: '9h' })?.dueTime,
    null,
);

const today = '2026-12-10';
const txt = formatDueForLlm(
    [
        parseDueCard({
            ...card,
            dueDate: '2026-12-07',
            dueTime: null,
            overdueDays: 3,
        })!,
        parseDueCard({
            ...card,
            id: 'c2',
            title: 'Payer',
            dueDate: today,
            dueTime: null,
        })!,
        parseDueCard({
            ...card,
            id: 'c3',
            title: 'Appeler',
            dueDate: '2026-12-11',
        })!,
    ],
    today,
);
assert.match(txt, /en retard de 3 jours \(échéance 2026-12-07\)/);
assert.match(txt, /Payer : aujourd'hui \(id c2\)/);
assert.match(txt, /Appeler : demain à 14:30/);
assert.match(formatDueForLlm([], today), /Aucune échéance/);

async function main() {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fake = (status: number, body: unknown) =>
        (async (url: string, init: RequestInit) => {
            calls.push({ url, init });
            return new Response(JSON.stringify(body), { status });
        }) as unknown as typeof fetch;

    const off = await fetchDueCards(
        { from: today, to: today },
        fake(200, []),
        {} as NodeJS.ProcessEnv,
    );
    assert.deepStrictEqual(off.ok ? null : off.reason, 'off');
    assert.strictEqual(calls.length, 0);

    const ok = await fetchDueCards(
        { from: today, to: '2026-12-16', overdue: true },
        fake(200, [card, { bad: 1 }]),
        env,
    );
    assert.ok(ok.ok && ok.value.length === 1);
    assert.strictEqual(
        calls[0].url,
        'http://techo.test/v1/cards/due?from=2026-12-10&to=2026-12-16&overdue=true',
    );
    assert.strictEqual(
        (calls[0].init.headers as Record<string, string>).Authorization,
        'Bearer tok',
    );

    const missing = await fetchDueCards(
        { from: today, to: today },
        fake(404, { error: { code: 'not_found' } }),
        env,
    );
    assert.strictEqual(missing.ok ? null : missing.reason, 'unsupported');

    const bad = await fetchDueCards(
        { from: today, to: today },
        fake(422, { error: { message: 'from invalide' } }),
        env,
    );
    assert.ok(
        !bad.ok &&
            bad.reason === 'error' &&
            /422 : from invalide/.test(bad.message),
    );

    const down = await fetchDueCards(
        { from: today, to: today },
        (async () => {
            throw new Error('ECONNREFUSED');
        }) as unknown as typeof fetch,
        env,
    );
    assert.ok(!down.ok && /injoignable/.test(down.message));

    calls.length = 0;
    const done = await completeCard(
        'c 1',
        true,
        fake(200, { ...card, state: 'done' }),
        env,
    );
    assert.ok(done.ok && done.value?.state === 'done');
    assert.strictEqual(
        calls[0].url,
        'http://techo.test/v1/cards/c%201/complete',
    );
    assert.strictEqual(calls[0].init.body, '{"done":true}');
    // 404 sur une carte : introuvable (pas « non supporté », pas une panne)
    const nf = await completeCard('zz', true, fake(404, {}), env);
    assert.ok(!nf.ok && nf.reason === 'missing');
    console.log('techo/client.test OK');
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
