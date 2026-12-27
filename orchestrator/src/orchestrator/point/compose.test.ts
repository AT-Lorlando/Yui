import assert from 'assert';
import { composeUser, parseChoices, suggestionId } from './compose';
import { eventItems, mailItems, taskItems } from './select';
import { NOW, card, event, mail } from './fixtures.test';

const contexts = [
    {
        id: 'ctx',
        title: 'Mission Alpha',
        note: 'démarre en mars',
        until: null,
        createdAt: 0,
    },
];
const items = [
    ...taskItems(
        [
            card({
                id: 'late',
                title: 'Envoyer la facture',
                dueDate: '2026-03-03',
            }),
            card({ id: 'undated', title: 'Relire le contrat' }),
            card({ id: 'far', title: 'Payer la taxe', dueDate: '2026-03-15' }),
        ],
        NOW,
    ),
    ...eventItems(
        [
            event({ id: 'today', title: 'Point équipe' }),
            event({ id: 'board', title: 'Comité Alpha', date: '2026-03-10' }),
            event({ id: 'lunch', title: 'Déjeuner', date: '2026-03-11' }),
        ],
        NOW,
    ),
    ...mailItems(
        [mail({ mailId: 'ask', subject: 'Contrat', ask: 'Signe le contrat' })],
        NOW,
    ),
];
let decided: string[] = [];
const input = {
    items,
    contexts,
    now: NOW,
    decided: (ids: string[]) => ids.some((i) => decided.includes(i)),
};
const { text, alias } = composeUser(input);
/** Nom court donné à un élément. */
const n = (id: string): string => {
    const hit = [...alias].find(([, a]) => a.id === id);
    assert.ok(hit, `${id} sans nom court`);
    return hit[0];
};
const parse = (o: unknown) => parseChoices(JSON.stringify(o), input, alias);
const suggest = (...s: object[]) => parse({ suggest: s })!.suggest;

// Tout est nommé, rien ne laisse passer un identifiant ; la date est donnée.
for (const s of [
    'Mission Alpha',
    'Relire le contrat',
    'Comité Alpha',
    'Michel',
    'reçu le 2026-03-06',
])
    assert.ok(text.includes(s), s);
assert.ok(text.includes('vendredi 6 mars 2026'));
assert.ok(text.includes('mar 2026-03-10'));
for (const id of ['undated', 'k:board', 'ctx', 'task:'])
    assert.ok(!text.includes(id), id);
assert.strictEqual(new Set(alias.keys()).size, items.length + 1);

// Un obligatoire ne s'écarte pas, un nom inconnu est ignoré.
let c = parse({
    order: ['t9', n('mail:ask'), n('task:late'), n('mail:ask'), 4],
    drop: [n('task:late'), n('event:k:lunch'), 'zz'],
    links: {
        [n('task:undated')]: n('ctx'),
        [n('event:k:board')]: 'c9',
        [n('ctx')]: n('ctx'),
        zz: n('ctx'),
    },
})!;
assert.deepStrictEqual(c.order, ['mail:ask', 'task:late']);
assert.deepStrictEqual(c.drop, ['event:k:lunch']);
assert.deepStrictEqual(c.links, { 'task:undated': 'ctx' });
assert.deepStrictEqual(c.suggest, []);

// Forme : bloc de code et bavardage lus, le reste rend null.
const fenced = `Voici :\n\`\`\`json\n{"order":["${n('task:late')}"]}\n\`\`\``;
assert.deepStrictEqual(parseChoices(fenced, input, alias)!.order, [
    'task:late',
]);
for (const bad of ['', 'pas de JSON', '["t1"]', '{"order":'])
    assert.strictEqual(parseChoices(bad, input, alias), null, bad);
c = parse({ order: 't1', drop: 3, links: ['t1'], suggest: [null, 'x', {}] })!;
assert.deepStrictEqual(c, { order: [], drop: [], links: {}, suggest: [] });

// Créer : avant l'événement, dans les 14 jours, une fois par élément.
const board = n('event:k:board');
const good = suggest({
    for: board,
    title: '  Préparer le\n comité Alpha ',
    date: '2026-03-08',
});
assert.strictEqual(good.length, 1);
assert.deepStrictEqual(
    { ...good[0], source: good[0].source.id },
    {
        id: suggestionId('create', 'event:k:board'),
        kind: 'create',
        source: 'event:k:board',
        title: 'Préparer le comité Alpha',
        date: '2026-03-08',
    },
);
assert.match(good[0].id, /^[\w-]{8,}$/);
for (const [why, s] of [
    ['après', { for: board, title: 'Préparer', date: '2026-03-11' }],
    ['passée', { for: board, title: 'Préparer', date: '2026-03-05' }],
    ['impossible', { for: board, title: 'Préparer', date: '2026-02-31' }],
    ['sans titre', { for: board, date: '2026-03-08' }],
    ['inconnu', { for: 'e9', title: 'Préparer', date: '2026-03-08' }],
    ['contexte', { for: n('ctx'), title: 'Préparer', date: '2026-03-08' }],
    ['loin', { for: n('mail:ask'), title: 'Signer', date: '2026-03-21' }],
] as const)
    assert.deepStrictEqual(suggest(s), [], why);
assert.strictEqual(
    suggest(
        { for: board, title: 'Relire les notes', date: '2026-03-08' },
        { for: board, title: 'Préparer la salle', date: '2026-03-09' },
    ).length,
    1,
);
assert.ok(
    suggest({ for: board, title: 'mot '.repeat(60), date: '2026-03-08' })[0]
        .title.length <= 80,
);

// Dater : une tâche sans date seulement, sous son propre titre.
const dated = suggest({ for: n('task:undated'), date: '2026-03-09' });
assert.deepStrictEqual(
    [dated[0].kind, dated[0].title, dated[0].date],
    ['date', 'Relire le contrat', '2026-03-09'],
);
// Jamais une deuxième tâche presque pareille.
const near = suggest({
    for: n('task:undated'),
    title: 'Relire le contrat de Michel',
    date: '2026-03-09',
})[0];
assert.deepStrictEqual([near.kind, near.title], ['date', 'Relire le contrat']);
assert.deepStrictEqual(suggest({ for: n('task:far'), date: '2026-03-09' }), []);

// Trois au plus ; un élément déjà tranché n'est plus proposé.
const many = [board, n('mail:ask'), n('task:far'), n('event:k:today')].map(
    (f) => ({ for: f, title: 'Préparer', date: '2026-03-06' }),
);
assert.strictEqual(suggest(...many).length, 3);
decided = ['event:k:board'];
assert.deepStrictEqual(suggest(many[0]), []);
console.log('compose.test.ts ok');
