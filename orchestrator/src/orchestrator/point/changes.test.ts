import assert from 'assert';
import { isIntact, undoPatch } from './changes';
import { card } from './fixtures.test';

const before = card({ id: 'a', title: 'Devis', tags: ['client'] });
const after = {
    ...before,
    title: 'Devis Alpha',
    tags: ['client', 'urgent'],
    dueDate: '2026-03-10',
    dueTime: '14:00',
};

// Remis comme avant ; l'heure part avec la date.
assert.deepStrictEqual(undoPatch(before, after, after), {
    title: 'Devis',
    tags: ['client'],
    dueDate: null,
});
assert.deepStrictEqual(undoPatch(after, before, before), {
    title: 'Devis Alpha',
    tags: ['client', 'urgent'],
    dueDate: '2026-03-10',
    dueTime: '14:00',
});

// Ce que Yui n'a pas touché reste comme il l'a mis depuis.
assert.deepStrictEqual(
    undoPatch(before, after, { ...after, body: 'v2', tags: ['urgent', 'pro'] }),
    { title: 'Devis', tags: ['pro'], dueDate: null },
);
// Déjà remis à la main : rien à faire.
assert.deepStrictEqual(undoPatch(before, after, before), {});
// Un champ changé par Yui puis par lui : rien n'est écrasé, même le reste.
for (const his of [
    { title: 'Devis Boréal' },
    { dueDate: '2026-03-12' },
    { dueTime: '15:00' },
])
    assert.strictEqual(undoPatch(before, after, { ...after, ...his }), null);

assert.ok(isIntact(after, { ...after, tags: ['urgent', 'client'] }));
for (const his of [
    { title: 'Autre' },
    { body: 'Salle 4' },
    { tags: ['client'] },
    { list: 'pro' },
    { dueDate: null },
    { dueTime: null },
    { state: 'done' as const },
])
    assert.strictEqual(
        isIntact(after, { ...after, ...his }),
        false,
        JSON.stringify(his),
    );
console.log('changes.test.ts ok');
