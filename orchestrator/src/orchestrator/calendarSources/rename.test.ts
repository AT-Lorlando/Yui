import assert from 'assert';
import type { RenameRule } from './model';
import { applyRenames, fold, renameMatches, renamePreview } from './rename';
import { occ } from './testUtil';

const rule = (p: Partial<RenameRule> & { match: RenameRule['match'] }) =>
    ({
        id: p.id ?? 'r1',
        sourceId: p.sourceId ?? 'outlook-pro',
        title: p.title ?? 'Point équipe',
        match: p.match,
    } as RenameRule);

// fold : accents, casse, espaces de bord
assert.strictEqual(fold('  Événement PRO '), 'evenement pro');

// « Événement pro » le mardi 01/12/2026 à 10:00 → « Point équipe »
const tuesday = rule({
    match: { title: { equals: 'evenement pro' }, weekday: 2, start: '10:00' },
});
const tue = occ({
    sourceId: 'outlook-pro',
    title: 'Événement pro',
    date: '2026-12-01',
    start: '10:00',
});
const wed = occ({
    sourceId: 'outlook-pro',
    title: 'Événement pro',
    date: '2026-12-02',
    start: '10:00',
});
const other = occ({
    sourceId: 'calendrier',
    title: 'Événement pro',
    date: '2026-12-01',
    start: '10:00',
});
const at11 = occ({
    sourceId: 'outlook-pro',
    title: 'Événement pro',
    date: '2026-12-01',
    start: '11:00',
});
assert.ok(renameMatches(tuesday, tue));
assert.ok(!renameMatches(tuesday, wed), 'mercredi : pas le bon jour');
assert.ok(!renameMatches(tuesday, other), 'autre source');
assert.ok(!renameMatches(tuesday, at11), 'autre heure');
const out = applyRenames([tue, wed, other], [tuesday]);
assert.deepStrictEqual(
    out.map((o) => o.title),
    ['Point équipe', 'Événement pro', 'Événement pro'],
);
assert.strictEqual(tue.title, 'Événement pro', 'entrée non modifiée');
assert.notStrictEqual(out[0], tue, 'nouvel objet');

// heure exigée → jamais une journée entière
const allDay = occ({
    sourceId: 'outlook-pro',
    title: 'Événement pro',
    date: '2026-12-01',
    allDay: true,
});
assert.ok(
    !renameMatches(
        rule({ match: { title: { equals: 'Événement pro' }, start: '10:00' } }),
        allDay,
    ),
);

// première règle qui s'applique gagne
const first = rule({
    id: 'a',
    title: 'Premier',
    match: { title: { contains: 'pro' } },
});
const second = rule({
    id: 'b',
    title: 'Second',
    match: { title: { equals: 'Événement pro' } },
});
assert.strictEqual(applyRenames([tue], [first, second])[0].title, 'Premier');
assert.strictEqual(applyRenames([tue], [second, first])[0].title, 'Second');

// contains : accents et casse ignorés ; lieu (contains)
const teams = occ({
    sourceId: 'outlook-pro',
    title: 'RÉUNION Équipe',
    location: 'Microsoft Teams Meeting',
});
assert.ok(
    renameMatches(
        rule({
            match: { title: { contains: 'reunion equipe' }, location: 'teams' },
        }),
        teams,
    ),
);
assert.ok(
    !renameMatches(
        rule({ match: { title: { contains: 'réunion' }, location: 'salle' } }),
        teams,
    ),
);
assert.ok(
    !renameMatches(
        rule({ match: { title: { contains: 'x' }, location: 'teams' } }),
        occ({ sourceId: 'outlook-pro', title: 'x' }),
    ),
    'lieu exigé, occurrence sans lieu',
);

// aperçu : ≤ 10 événements à venir, triés, avec from/to
const many = [];
for (let i = 0; i < 15; i++) {
    const d = new Date(Date.UTC(2026, 10, 20 + i, 12));
    many.push(
        occ({
            sourceId: 'outlook-pro',
            title: 'Événement pro',
            date: d.toISOString().slice(0, 10),
            start: '09:00',
        }),
    );
}
many.reverse();
const all = rule({ match: { title: { equals: 'événement pro' } } });
const preview = renamePreview(all, many, '2026-11-25');
assert.strictEqual(preview.length, 10);
assert.strictEqual(preview[0].date, '2026-11-25');
assert.strictEqual(preview[9].date, '2026-12-04');
assert.deepStrictEqual(Object.keys(preview[0]).sort(), [
    'date',
    'from',
    'key',
    'start',
    'to',
]);
assert.strictEqual(preview[0].from, 'Événement pro');
assert.strictEqual(preview[0].to, 'Point équipe');
assert.strictEqual(renamePreview(all, many, '2026-11-25', 3).length, 3);
assert.strictEqual(renamePreview(all, many, '2027-01-01').length, 0);

console.log('rename.test.ts OK');
