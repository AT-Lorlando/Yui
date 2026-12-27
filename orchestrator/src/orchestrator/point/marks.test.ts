import assert from 'assert';
import {
    clearItems,
    handleItem,
    handledSince,
    isMuted,
    purgeMarks,
    unhandle,
    type Marks,
} from './marks';
import type { PointItem } from './model';
import { eventItems, mailItems, taskItems } from './select';
import { NOW, at, card, event, mail } from './fixtures.test';

const day = (d: number, h = 9) => new Date(2026, 2, d, h);
const task = (over: object = {}) =>
    taskItems([card({ id: 't', ...over })], NOW)[0];
const meeting = (over: object = {}) =>
    eventItems([event({ id: 'e', date: '2026-03-10', ...over })], NOW)[0];
const ask = (over: object = {}) =>
    mailItems([mail({ mailId: 'm', ask: 'Réponds', ...over })], NOW)[0];
const cleared = (item: PointItem, when: Date): Marks =>
    clearItems({}, [item], when);

// Une tâche encore ouverte revient le lendemain, pas avant.
let m = cleared(task(), NOW);
assert.strictEqual(isMuted(task(), m, day(6, 23)), true);
assert.strictEqual(isMuted(task(), m, day(7, 0)), false);
assert.strictEqual(isMuted(task({ dueDate: '2026-03-06' }), m, day(6)), false);

// Un mail effacé ne revient pas ; la réponse suivante est un autre mail.
m = cleared(ask(), NOW);
assert.strictEqual(isMuted(ask(), m, day(9)), true);
assert.strictEqual(isMuted(ask({ mailId: 'm2' }), m, day(9)), false);

// Un rendez-vous effacé à l'avance revient la veille et le jour même.
m = cleared(meeting(), NOW);
assert.strictEqual(isMuted(meeting(), m, day(8)), true);
assert.strictEqual(isMuted(meeting(), m, day(9)), false);
m = cleared(meeting(), day(9));
assert.strictEqual(isMuted(meeting(), m, day(9, 20)), true);
assert.strictEqual(isMuted(meeting(), m, day(10)), false);
m = cleared(meeting(), day(10, 8));
assert.strictEqual(isMuted(meeting(), m, day(10, 9)), true);
// Déplacé : de retour tout de suite.
assert.strictEqual(isMuted(meeting({ start: '17:00' }), m, day(10, 9)), false);
assert.strictEqual(isMuted(meeting({ location: 'B' }), m, day(10, 9)), false);

// L'effacement suit le rendez-vous quand une autre source l'apporte.
m = cleared(meeting({ keys: ['z:1'] }), NOW);
assert.strictEqual(isMuted(meeting({ keys: ['a:9', 'z:1'] }), m, NOW), true);

// Traité : caché pour de bon, gardé pour « Fait », et reprenable.
m = handleItem({}, ask(), NOW);
assert.strictEqual(isMuted(ask(), m, day(12)), true);
assert.deepStrictEqual(
    handledSince(m, at(6)).map((h) => [h.item.id, h.at]),
    [['mail:m', NOW.getTime()]],
);
assert.deepStrictEqual(handledSince(m, NOW.getTime() + 1), []);
// « Effacer » ne fait pas d'un mail traité un mail seulement effacé.
assert.strictEqual(
    handledSince(clearItems(m, [ask()], day(6, 15)), 0).length,
    1,
);
const back = unhandle(m, ask());
assert.strictEqual(isMuted(ask(), back, NOW), false);
assert.strictEqual(
    isMuted(ask(), m, NOW),
    true,
    'pas de modification sur place',
);

// Purge : deux semaines, et jamais tant que sa source le rend encore (une
// demande traitée dont l'échéance est dans un mois reviendrait).
m = clearItems(cleared(task(), day(1)), [ask()], day(10));
assert.deepStrictEqual(Object.keys(purgeMarks(m, [], day(16))), ['mail:m']);
assert.deepStrictEqual(Object.keys(purgeMarks(m, [ask()], day(30))), [
    'mail:m',
]);
console.log('marks.test.ts ok');
