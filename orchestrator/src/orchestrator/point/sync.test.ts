import assert from 'assert';
import { suggestionId, type Suggestion } from './compose';
import { clearItems, handleItem } from './marks';
import type { Point, PointItem } from './model';
import { eventItems, heldItems, mailItems, taskItems } from './select';
import { syncPoint, type Fresh } from './sync';
import { NOW, at, card, event, held, mail } from './fixtures.test';

const point = (items: PointItem[], over: Partial<Point> = {}): Point => ({
    at: NOW.getTime(),
    since: at(5, 18),
    items,
    done: [],
    order: [],
    links: {},
    suggestions: [],
    undated: 0,
    aside: 0,
    failed: [],
    ...over,
});
const fresh = (over: Partial<Fresh> = {}): Fresh => ({
    cards: [],
    events: [],
    eventsComplete: true,
    eventsLate: false,
    mails: [],
    mailsLate: false,
    held: [],
    ...over,
});
const ids = (p: Point) => p.items.map((i) => i.id).sort();
const done = (p: Point) => p.done.map((d) => d.item.id).sort();

// Tâches relues : cochée → faite, supprimée ou annulée → partie, déplacée →
// nouvelle date, nouvelle obligatoire → ajoutée, sans date → comptée.
const before = taskItems(
    ['a', 'b', 'c', 'd'].map((id) => card({ id, dueDate: '2026-03-06' })),
    NOW,
);
let p = syncPoint(
    point(before),
    fresh({
        cards: [
            card({
                id: 'a',
                dueDate: '2026-03-06',
                state: 'done',
                doneAt: at(6, 12),
            }),
            card({
                id: 'b',
                dueDate: '2026-03-06',
                state: 'canceled',
                doneAt: at(6),
            }),
            card({ id: 'd', dueDate: '2026-03-08' }),
            card({ id: 'new', dueDate: '2026-03-06' }),
            card({ id: 'far', dueDate: '2026-04-06' }),
            card({ id: 'u1' }),
            card({ id: 'u2' }),
            card({ id: 'old', state: 'done', doneAt: at(5, 9) }),
            card({ id: 'milk', list: 'courses', state: 'done', doneAt: at(6) }),
        ],
    }),
    {},
    NOW,
);
assert.deepStrictEqual(ids(p), ['task:d', 'task:new']);
assert.strictEqual(p.items.find((i) => i.id === 'task:d')!.date, '2026-03-08');
assert.deepStrictEqual(done(p), ['task:a']);
assert.strictEqual(p.undated, 2);
assert.deepStrictEqual(p.failed, []);

// Décochée, une tâche revient, même sans date.
const [again] = taskItems([card({ id: 'again' })], NOW);
p = syncPoint(
    point([], { done: [{ item: again, at: at(6) }] }),
    fresh({ cards: [card({ id: 'again' })] }),
    {},
    NOW,
);
assert.deepStrictEqual([ids(p), done(p)], [['task:again'], []]);

// Techō muet : rien ne disparaît, rien ne passe pour fait.
const known = point(before, {
    undated: 4,
    done: [{ item: { ...before[0], id: 'task:z' }, at: at(6) }],
});
p = syncPoint(known, fresh({ cards: null }), {}, NOW);
assert.deepStrictEqual(ids(p), ids(known));
assert.deepStrictEqual(done(p), ['task:z']);
assert.strictEqual(p.undated, 4);
assert.deepStrictEqual(p.failed, ['tasks']);
// Et la source nommée ne l'est plus dès qu'elle répond.
assert.deepStrictEqual(syncPoint(p, fresh(), {}, NOW).failed, []);

// Une tâche effacée aujourd'hui n'est pas « nouvelle ».
const late = card({ id: 'late', dueDate: '2026-03-02' });
const muted = clearItems({}, taskItems([late], NOW), NOW);
assert.deepStrictEqual(
    ids(syncPoint(point([]), fresh({ cards: [late] }), muted, NOW)),
    [],
);

// Rendez-vous relus : déplacé, annulé, ajouté, et le même sous un autre nom.
const agenda = [
    event({ id: 'moved', title: 'Un', date: '2026-03-09', start: '10:00' }),
    event({ id: 'gone', title: 'Deux', date: '2026-03-09' }),
    event({ id: 'twin', title: 'Trois', date: '2026-03-07', keys: ['z:1'] }),
];
const shown = eventItems(agenda, NOW);
const after = [
    { ...agenda[0], start: '11:00' },
    { ...agenda[2], id: 'other', keys: ['a:7', 'z:1'] },
    event({ id: 'added', title: 'Quatre', date: '2026-03-07' }),
    event({ id: 'optional', title: 'Cinq', date: '2026-03-10' }),
];
p = syncPoint(point(shown), fresh({ events: after }), {}, NOW);
assert.deepStrictEqual(ids(p), ['event:k:added', 'event:k:moved', 'event:z:1']);
assert.strictEqual(
    p.items.find((i) => i.id === 'event:k:moved')!.time,
    '11:00',
);
// Lecture partielle ou en échec : l'absent n'est pas annulé.
p = syncPoint(
    point(shown),
    fresh({ events: after, eventsComplete: false }),
    {},
    NOW,
);
assert.ok(ids(p).includes('event:k:gone'));
assert.deepStrictEqual(p.failed, ['agenda']);
p = syncPoint(point(shown), fresh({ events: null }), {}, NOW);
assert.deepStrictEqual(ids(p), shown.map((i) => i.id).sort());
// Une source qui ne répond plus se nomme ; ce que les autres disent fait foi.
p = syncPoint(
    point(shown),
    fresh({ events: after, eventsLate: true }),
    {},
    NOW,
);
assert.ok(!ids(p).includes('event:k:gone'));
assert.deepStrictEqual(p.failed, ['agenda']);

// Rendez-vous d'hier : la lecture commence aujourd'hui, il reste dans le point ;
// annulé avant d'avoir lieu aujourd'hui, il n'a pas eu lieu.
const yesterday = eventItems(
    [event({ id: 'y', date: '2026-03-05', start: '19:00' })],
    new Date(2026, 2, 5, 12),
);
const morning = eventItems(
    [event({ id: 'm', start: '10:00' }), event({ id: 'x', start: '11:00' })],
    new Date(2026, 2, 6, 8),
);
p = syncPoint(
    point([...yesterday, ...morning]),
    fresh({
        events: [
            event({ id: 'm', start: '10:00' }),
            event({ id: 'extra', title: 'Imprévu', start: '09:00' }),
        ],
    }),
    {},
    NOW,
);
assert.deepStrictEqual(ids(p), ['event:k:m', 'event:k:y']);
assert.deepStrictEqual(done(p), ['event:k:extra']);

// Mails et retenus : un instantané, moins ce qui a été traité.
const mails = mailItems(
    [
        mail({ mailId: 'm1', subject: 'Un', ask: 'Réponds' }),
        mail({ mailId: 'm2', subject: 'Deux', ask: 'Signe' }),
    ],
    NOW,
);
const kept = heldItems([held({ key: 'h' })]);
p = syncPoint(
    point([...mails, ...kept], { failed: ['tasks'] }),
    fresh({ mailsLate: true, held: null }),
    handleItem({}, mails[0], NOW),
    NOW,
);
assert.deepStrictEqual(ids(p), ['held:koya:h', 'mail:m2']);
assert.deepStrictEqual(done(p), ['mail:m1']);
assert.deepStrictEqual(p.failed, ['mail', 'held']);
assert.deepStrictEqual(
    syncPoint(p, fresh({ mails: null }), {}, NOW).failed,
    ['mail'],
    'chaque panne est celle du moment',
);

// Suggestions : tant que leur origine tient.
const suggestion = (
    kind: Suggestion['kind'],
    source: PointItem,
    date: string,
): Suggestion => ({
    id: suggestionId(kind, source.id),
    kind,
    source,
    title: 'Préparer',
    date,
});
const [undated] = taskItems([card({ id: 'u' })], NOW);
const board = eventItems([event({ id: 'b', date: '2026-03-10' })], NOW)[0];
const all = point([], {
    suggestions: [
        suggestion('date', undated, '2026-03-09'),
        suggestion('create', board, '2026-03-08'),
        suggestion('create', mails[1], '2026-03-08'),
        suggestion('create', mails[0], '2026-03-05'),
    ],
});
const left = (f: Partial<Fresh>, marks = {}) =>
    syncPoint(all, fresh(f), marks, NOW).suggestions.map((s) => s.source.id);
const boardAt = (date: string) => [event({ id: 'b', date })];
assert.deepStrictEqual(
    left({ cards: [card({ id: 'u' })], events: boardAt('2026-03-10') }),
    ['task:u', 'event:k:b', 'mail:m2'],
);
assert.deepStrictEqual(
    left({
        cards: [card({ id: 'u', dueDate: '2026-03-30' })],
        events: boardAt('2026-03-07'),
    }),
    ['mail:m2'],
    'datée entre-temps ; avancé avant la date proposée',
);
assert.deepStrictEqual(left({}, handleItem({}, mails[1], NOW)), []);
assert.deepStrictEqual(left({ cards: null, events: null }), [
    'task:u',
    'event:k:b',
    'mail:m2',
]);
console.log('sync.test.ts ok');
