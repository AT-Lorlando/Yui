import assert from 'assert';
import type { Point } from './model';
import { suggestionId } from './compose';
import { eventItems, heldItems, mailItems, taskItems } from './select';
import { dayLabel, pointText, renderPoint, type PointRow } from './view';
import { NOW, at, card, event, held, mail } from './fixtures.test';

const contexts = [
    { id: 'c', title: 'Mission Alpha', note: null, until: null, createdAt: 0 },
];
const point = (over: Partial<Point> = {}): Point => ({
    at: NOW.getTime(),
    since: at(5, 18),
    items: [],
    done: [],
    order: [],
    links: {},
    suggestions: [],
    undated: 0,
    aside: 0,
    failed: [],
    ...over,
});
const render = (over: Partial<Point> = {}, now = NOW) =>
    renderPoint(point(over), contexts, now);
const brief = (rows: PointRow[]) => rows.map((r) => [r.id, r.when]);

// Jours
const T = '2026-03-06';
for (const [d, label] of [
    ['2026-03-05', 'hier'],
    ['2026-03-06', "aujourd'hui"],
    ['2026-03-07', 'demain'],
    ['2026-03-08', 'dimanche'],
    ['2026-03-12', 'jeudi'],
    ['2026-03-13', 'vendredi 13 mars'],
    ['2026-04-01', 'mercredi 1er avril'],
    ['2026-03-02', 'lundi 2 mars'],
])
    assert.strictEqual(dayLabel(d, T), label);

const tasks = taskItems(
    [
        card({ id: 'late3', dueDate: '2026-03-03' }),
        card({ id: 'late1', dueDate: '2026-03-05', dueTime: '10:00' }),
        card({ id: 'today', dueDate: '2026-03-06', dueTime: '18:00' }),
        card({ id: 'soon', dueDate: '2026-03-07' }),
        card({ id: 'plain' }),
    ],
    NOW,
);
const events = eventItems(
    [
        event({ id: 'later', start: '16:00', location: 'Salle 2' }),
        event({ id: 'tomorrow', date: '2026-03-07', start: '09:00' }),
        event({
            id: 'trip',
            allDay: true,
            date: '2026-03-05',
            endDate: '2026-03-08',
        }),
    ],
    NOW,
);
let v = render({ items: [...events, ...tasks] });
assert.deepStrictEqual(brief(v.todo), [
    ['task:late3', 'en retard de 3 jours'],
    ['task:late1', "en retard d'un jour"],
    ['task:today', "aujourd'hui 18:00"],
    ['task:plain', null],
]);
assert.deepStrictEqual(brief(v.upcoming), [
    ['event:k:trip', 'en cours'],
    ['event:k:later', "aujourd'hui 16:00"],
    ['task:soon', 'demain'],
    ['event:k:tomorrow', 'demain 09:00'],
]);
assert.strictEqual(
    v.headline,
    "2 en retard, 1 à faire et 1 rendez-vous aujourd'hui",
);
assert.strictEqual(v.todo[0].late, true);
assert.strictEqual(v.todo[2].late, false);

// Point d'hier soir lu ce matin : rien n'a été relu, tout s'est décalé d'un jour.
v = render({ items: [...events, ...tasks] }, new Date(2026, 2, 7, 8));
assert.deepStrictEqual(Object.fromEntries(brief([...v.todo, ...v.upcoming])), {
    'task:late3': 'en retard de 4 jours',
    'task:late1': 'en retard de 2 jours',
    'task:today': "en retard d'un jour",
    'task:soon': "aujourd'hui",
    'task:plain': null,
    'event:k:trip': 'en cours',
    'event:k:tomorrow': "aujourd'hui 09:00",
});
assert.deepStrictEqual(brief(v.done), [['event:k:later', 'hier 16:00']]);

// Fait : le plus récent d'abord, tâches, mails et rendez-vous mêlés ; le jour
// n'est dit que si ce n'est pas aujourd'hui.
const ended = eventItems(
    [event({ id: 'e', start: '12:00' })],
    new Date(2026, 2, 6, 9),
);
const done = taskItems([card({ id: 'd' })], NOW)[0];
v = render({ items: ended, done: [{ item: done, at: at(6, 11) }] });
assert.deepStrictEqual(brief(v.done), [
    ['event:k:e', '12:00'],
    ['task:d', null],
]);
assert.strictEqual(v.upcoming.length, 0);

// Ce qui presse, puis ce qui l'occupe en ce moment, puis le reste ; dans chaque
// groupe l'ordre du rangement, un obligatoire arrivé depuis passe devant.
v = render({
    items: [...tasks, ...taskItems([card({ id: 'other' })], NOW)],
    order: ['task:other', 'task:plain', 'task:today', 'task:late1'],
    links: { 'task:plain': 'c', 'task:today': 'expiré' },
});
assert.deepStrictEqual(
    v.todo.map((r) => [r.id, r.context]),
    [
        ['task:late3', null],
        ['task:today', null],
        ['task:late1', null],
        ['task:plain', 'Mission Alpha'],
        ['task:other', null],
    ],
);

// Bornes : le reste est compté, et le titre compte tout.
v = render({
    items: [
        ...taskItems(
            Array.from({ length: 18 }, (_, i) =>
                card({ id: `t${i}`, dueDate: '2026-03-01' }),
            ),
            NOW,
        ),
        ...eventItems(
            Array.from({ length: 17 }, (_, i) => event({ id: `e${i}` })),
            NOW,
        ),
    ],
    done: Array.from({ length: 12 }, (_, i) => ({
        item: { ...done, id: `task:x${i}` },
        at: at(6, 10),
    })),
});
assert.deepStrictEqual(
    [v.todo.length, v.upcoming.length, v.done.length],
    [15, 15, 10],
);
assert.deepStrictEqual(v.more, { todo: 3, upcoming: 2, done: 2 });
assert.strictEqual(v.headline, "18 en retard, 17 rendez-vous aujourd'hui");

// Titre
const asks = mailItems(
    [
        mail({ mailId: 'a', ask: 'Réponds à Michel', dueAt: '2026-03-10' }),
        mail({ mailId: 'b', ask: 'Signe', subject: 'B' }),
    ],
    NOW,
);
assert.strictEqual(render({ items: asks }).headline, '2 demandes');
assert.strictEqual(render({ items: [asks[1]] }).headline, '1 demande');
assert.strictEqual(render({ items: asks }).todo[0].when, 'pour mardi');
// « … ce matin » ne se comprend qu'avec le jour où c'est arrivé.
const received = (day: number) =>
    render({
        items: [
            ...mailItems(
                [mail({ mailId: 'r', notify: true, at: at(day) })],
                NOW,
            ),
            ...heldItems([held({ key: 'r', at: at(day) })]),
        ],
    }).todo.map((r) => r.when);
assert.deepStrictEqual(received(6), [null, null]);
assert.deepStrictEqual(received(5), ['reçu hier', 'reçu hier']);
assert.deepStrictEqual(received(4)[0], 'reçu mercredi 4 mars');
assert.strictEqual(render().headline, "Rien d'urgent");
assert.strictEqual(
    render({ failed: ['tasks', 'agenda'] }).headline,
    'Point incomplet',
);
assert.strictEqual(
    render({ items: asks, failed: ['tasks'] }).headline,
    '2 demandes',
);
assert.deepStrictEqual(render({ failed: ['tasks', 'held'] }).failed, [
    'tâches',
    'retenus',
]);
const urgentHeld = heldItems([held({ key: 'k', importance: 'urgent' })]);
assert.strictEqual(
    render({ items: urgentHeld }).headline,
    "1 à faire aujourd'hui",
);

// Suggestions : d'où elle vient, et rien au passé.
const board = eventItems(
    [
        event({
            id: 'b',
            title: 'Comité Alpha',
            date: '2026-03-10',
            start: '10:00',
        }),
    ],
    NOW,
)[0];
const suggestion = (date: string) => ({
    id: suggestionId('create', board.id),
    kind: 'create' as const,
    source: board,
    title: 'Préparer le comité',
    date,
});
v = render({ suggestions: [suggestion('2026-03-08')] });
assert.deepStrictEqual(v.suggestions, [
    {
        id: suggestionId('create', board.id),
        kind: 'create',
        title: 'Préparer le comité',
        date: '2026-03-08',
        when: 'dimanche',
        about: 'Comité Alpha',
        aboutWhen: 'mardi 10:00',
    },
]);
assert.deepStrictEqual(
    render({ suggestions: [suggestion('2026-03-05')] }).suggestions,
    [],
);

// Pas de point
v = renderPoint(null, contexts, NOW);
assert.deepStrictEqual([v.at, v.headline, v.todo], [null, null, []]);
assert.strictEqual(v.contexts[0].title, 'Mission Alpha');

// Texte lu à voix haute : mêmes lignes, sans identifiant ni adresse.
v = render({
    items: [
        ...taskItems(
            [
                card({
                    id: '3f2a-card',
                    title: 'Lire https://exemple.fr/x?id=9 ce soir',
                    dueDate: '2026-03-03',
                }),
                card({
                    id: 'u',
                    title: 'https://exemple.fr/y',
                    tags: ['urgent'],
                }),
            ],
            NOW,
        ),
        asks[0],
        board,
    ],
    done: [{ item: { ...done, title: 'Réserver le train' }, at: at(6, 11) }],
    suggestions: [suggestion('2026-03-08')],
    undated: 3,
    aside: 1,
    failed: ['held'],
});
const text = pointText(v);
assert.deepStrictEqual(text.split('\n'), [
    "1 en retard, 1 à faire aujourd'hui, 1 demande.",
    'À traiter : Lire ce soir, en retard de 3 jours ; un lien, urgent ; Réponds à Michel (Michel, Objet a), pour mardi.',
    'À venir : mardi à 10h, Comité Alpha.',
    'Fait : Réserver le train.',
    'Proposition : Préparer le comité, dimanche (pour Comité Alpha, mardi à 10h).',
    '3 tâches sans date.',
    '1 élément effacé, laissé de côté.',
    'Pas pu lire : retenus.',
]);
assert.ok(!/3f2a|https?:|task:|mail:/.test(text));
assert.strictEqual(pointText(render()), "Rien d'urgent.");

// Trop long pour être dit : le reste est annoncé.
v = render({
    items: taskItems(
        Array.from({ length: 20 }, (_, i) =>
            card({ id: `t${i}`, title: `T${i}`, dueDate: '2026-03-05' }),
        ),
        NOW,
    ),
});
assert.match(pointText(v), /T7, en retard d'un jour ; et 12 autres\.$/);
console.log('view.test.ts ok');
