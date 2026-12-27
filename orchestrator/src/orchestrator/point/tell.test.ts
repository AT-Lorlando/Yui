import assert from 'assert';
import { mailItems } from './select';
import { parseOps, tellUser } from './tell';
import { NOW, card, mail } from './fixtures.test';

const cards = [
    card({ id: 'a', title: 'Envoyer le devis', dueDate: '2026-03-05' }),
    card({
        id: 'b',
        title: 'Appeler le garage',
        tags: ['voiture', 'urgent'],
        dueDate: '2026-03-06',
        dueTime: '18:00',
    }),
    card({ id: 'c', title: 'Lait', list: 'courses' }),
    card({ id: 'd', title: 'Déjà faite', state: 'done' }),
];
const [reply] = mailItems([mail({ mailId: 'm', ask: 'Réponds à Alpha' })], NOW);
const { text, alias } = tellUser({
    text: "J'ai envoyé\nle devis",
    cards,
    items: [reply],
    now: NOW,
});

// Tout ce que le modèle peut nommer, daté, et la phrase telle quelle.
for (const part of [
    'vendredi 6 mars 2026 à 14:05',
    'sam 2026-03-07',
    't1 Envoyer le devis : en retard de 1 jour (échéance 2026-03-05)',
    "t2 Appeler le garage : aujourd'hui à 18:00, urgent",
    't3 Lait [liste courses] : sans date',
    'm1 Réponds à Alpha',
    "« J'ai envoyé le devis »",
])
    assert.ok(text.includes(part), `${part}\n---\n${text}`);
assert.ok(!text.includes('Déjà faite'));

const parse = (o: unknown) => parseOps(JSON.stringify(o), alias, NOW)!;
const summary = (o: unknown) =>
    parse(o).ops.map((op) =>
        op.do === 'add'
            ? [op.do, op.input]
            : op.do === 'change'
            ? [op.do, op.card.id, op.patch]
            : [op.do, op.do === 'done' ? op.card.id : op.item.id],
    );

// Cocher, traiter, créer, décaler, retirer une date.
assert.deepStrictEqual(
    summary({
        ops: [
            { do: 'done', id: 't1' },
            { do: 'done', id: 'm1' },
            {
                do: 'add',
                title: ' Payer  la facture ',
                date: null,
                urgent: true,
            },
            { do: 'change', id: 't2', date: '2026-03-10', urgent: false },
            { do: 'change', id: 't2', date: null },
        ],
    }),
    [
        ['done', 'a'],
        ['handled', 'mail:m'],
        ['add', { title: 'Payer la facture', tags: ['urgent'] }],
        ['change', 'b', { tags: ['voiture'], dueDate: '2026-03-10' }],
        ['change', 'b', { dueDate: null }],
    ],
);

// Une heure seule : la prochaine fois qu'il sera cette heure (il est 14:05).
assert.deepStrictEqual(
    summary({
        ops: [
            { do: 'add', title: 'Rappeler Michel', time: '18:00' },
            { do: 'add', title: 'Sortir le bac', time: '08:00' },
            { do: 'change', id: 't3', time: '19:00' },
            // En retard : « à 18 h » n'est pas l'échéance d'hier.
            { do: 'change', id: 't1', time: '18:00' },
        ],
    }),
    [
        [
            'add',
            {
                title: 'Rappeler Michel',
                dueDate: '2026-03-06',
                dueTime: '18:00',
            },
        ],
        [
            'add',
            {
                title: 'Sortir le bac',
                dueDate: '2026-03-07',
                dueTime: '08:00',
            },
        ],
        ['change', 'c', { dueDate: '2026-03-06', dueTime: '19:00' }],
        ['change', 'a', { dueDate: '2026-03-06', dueTime: '18:00' }],
    ],
);

// Nom ou geste inconnu : ignoré ; répété : une fois.
let told = parse({
    ops: [
        { do: 'done', id: 't9' },
        { do: 'delete', id: 't1' },
        { do: 'change', id: 'm1', title: 'x' },
        'n’importe quoi',
        null,
        { do: 'done', id: 't1' },
        { do: 'done', id: 't1' },
    ],
});
assert.strictEqual(told.ops.length, 1);
assert.deepStrictEqual([told.refused, told.question], [[], null]);

// Refusé : dit avec son titre, sans rien d'inventé à la place.
told = parse({
    ops: [
        { do: 'add', title: 'Payer', date: '2026-03-01' },
        { do: 'add', title: '' },
        { do: 'change', id: 't1', date: '2026-02-31' },
        { do: 'change', id: 't2', date: '2026-03-06' },
    ],
});
assert.deepStrictEqual(told.ops, []);
assert.deepStrictEqual(told.refused, [
    'Payer : date déjà passée (2026-03-01)',
    'Nouvelle tâche : titre manquant',
    'Envoyer le devis : date invalide (AAAA-MM-JJ)',
    'Appeler le garage : rien à changer',
]);

// Dix au plus.
told = parse({
    ops: Array.from({ length: 11 }, (_, i) => ({ do: 'add', title: `n${i}` })),
});
assert.strictEqual(told.ops.length, 10);

// Rien compris : une question, celle du modèle ou la nôtre.
assert.strictEqual(
    parse({ ops: [], question: ' Lequel\ndes deux ? ' }).question,
    'Lequel des deux ?',
);
// Un nom court échappé dans la question se lit comme un titre.
assert.strictEqual(
    parse({ ops: [], question: 'Tu parles de t1 ou de m1 ? (t9)' }).question,
    'Tu parles de « Envoyer le devis » ou de « Réponds à Alpha » ? (t9)',
);
assert.ok(parse({}).question);
assert.ok(parse({ ops: [{ do: 'done', id: 't9' }] }).question);
assert.strictEqual(parseOps('Bien sûr !', alias, NOW), null);
console.log('tell.test.ts ok');
