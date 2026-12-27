import assert from 'assert';
import { morningDue } from './morning';

const at = (day: number, h: number, m = 0) => new Date(2026, 2, day, h, m);
const due = (
    now: Date,
    last: string | null,
    wake: { at: Date; afterMin: number } | null = null,
) =>
    morningDue({
        now,
        last,
        wake: wake && { at: wake.at.getTime(), afterMin: wake.afterMin },
    });

// Sans réveil : 9 h, une fois par jour, rattrapé si le serveur était arrêté.
assert.strictEqual(due(at(6, 8, 59), null), false);
assert.strictEqual(due(at(6, 9), '2026-03-05'), true);
assert.strictEqual(due(at(6, 9, 1), '2026-03-06'), false);
assert.strictEqual(due(at(6, 16), '2026-03-05'), true);

// Avec un réveil : après lui et son délai, même s'il est plus tard que 9 h.
const wake = { at: at(6, 6, 30), afterMin: 5 };
assert.strictEqual(due(at(6, 6, 34), '2026-03-05', wake), false);
assert.strictEqual(due(at(6, 6, 35), '2026-03-05', wake), true);
const late = { at: at(6, 10), afterMin: 5 };
assert.strictEqual(due(at(6, 9, 30), '2026-03-05', late), false);
assert.strictEqual(due(at(6, 10, 5), '2026-03-05', late), true);
console.log('morning.test.ts ok');
