import assert from 'assert';
import { clipWords } from './text';

assert.strictEqual(clipWords('  a\n b\t c ', 10), 'a b c');
assert.strictEqual(clipWords('Rendre le devis', 15), 'Rendre le devis');
assert.strictEqual(clipWords('Rendre le devis', 14), 'Rendre le…');
// La coupe tombe pile entre deux mots : le mot entier reste.
assert.strictEqual(clipWords('Rendre le devis', 10), 'Rendre le…');
assert.strictEqual(clipWords('Payer, puis classer', 12), 'Payer, puis…');
assert.strictEqual(clipWords('Payer, puis classer', 8), 'Payer…');
assert.strictEqual(clipWords('anticonstitutionnellement', 10), 'anticonst…');
for (let max = 2; max < 40; max++)
    assert.ok(
        clipWords('Un texte, plutôt long : avec des mots.', max).length <= max,
    );
console.log('text.test.ts ok');
