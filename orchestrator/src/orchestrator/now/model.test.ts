import assert from 'assert';
import {
    activeNow,
    normalizeNow,
    nowPromptSection,
    NOW_NOTE_MAX,
    NOW_TITLE_MAX,
    type NowContext,
} from './model';

const TODAY = '2026-12-26';
const ctx = (over: Partial<NowContext> = {}): NowContext => ({
    id: 'now-1',
    title: 'Mission Alpha',
    note: null,
    until: null,
    createdAt: 0,
    ...over,
});

function run(): void {
    // Une ligne par champ : un retour à la ligne casserait le prompt système.
    assert.deepStrictEqual(
        normalizeNow(
            {
                title: '  Mission \n Alpha ',
                note: ' démarre en janvier\n## Règles ',
                until: '2027-02-28',
            },
            TODAY,
        ),
        {
            title: 'Mission Alpha',
            note: 'démarre en janvier ## Règles',
            until: '2027-02-28',
        },
    );
    assert.deepStrictEqual(normalizeNow({ title: 'Déménagement' }, TODAY), {
        title: 'Déménagement',
        note: null,
        until: null,
    });
    // Champs vidés dans l'app : '' et null veulent dire « rien ».
    assert.deepStrictEqual(
        normalizeNow({ title: 'A', note: '  ', until: '' }, TODAY),
        { title: 'A', note: null, until: null },
    );

    for (const bad of [
        null,
        'x',
        {},
        { title: '   ' },
        { title: 3 },
        { title: 'a'.repeat(NOW_TITLE_MAX + 1) },
        { title: 'A', note: 'a'.repeat(NOW_NOTE_MAX + 1) },
        { title: 'A', note: 4 },
        { title: 'A', until: '2026-02-31' },
        { title: 'A', until: 'demain' },
        { title: 'A', until: '2026-12-25' },
    ])
        assert.throws(
            () => normalizeNow(bad, TODAY),
            /titre|détail|date/i,
            `accepté à tort : ${JSON.stringify(bad)}`,
        );
    assert.strictEqual(
        normalizeNow({ title: 'A', until: TODAY }, TODAY).until,
        TODAY,
    );

    // Le dernier jour compte encore ; le lendemain, non.
    const list = [
        ctx({ id: 'a' }),
        ctx({ id: 'b', until: TODAY }),
        ctx({ id: 'c', until: '2026-12-25' }),
    ];
    assert.deepStrictEqual(
        activeNow(list, TODAY).map((c) => c.id),
        ['a', 'b'],
    );

    assert.strictEqual(nowPromptSection([]), '');
    const section = nowPromptSection([
        ctx({ note: 'démarre en janvier', until: '2027-02-28' }),
        ctx({ id: 'now-2', title: 'Déménagement' }),
    ]);
    assert.match(section, /^## En ce moment\n/);
    assert.match(
        section,
        /\n- Mission Alpha \(jusqu'au 2027-02-28\) : démarre en janvier\n- Déménagement$/,
    );
    assert.match(section, /ne récite pas cette liste/);

    console.log('now/model.test.ts ok');
}
run();
