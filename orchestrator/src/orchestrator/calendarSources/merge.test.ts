import assert from 'assert';
import {
    isGenericTitle,
    mergeable,
    mergeOccurrences,
    normalizeTitle,
    sameSlot,
    unifiedKey,
} from './merge';
import { occ, src } from './testUtil';

const sources = [
    src('perso', { role: 'perso', name: 'Perso' }),
    src('outlook-pro', { role: 'pro', name: 'Outlook pro' }),
    src('calendrier', { role: 'pro', name: 'Calendrier' }),
    src('famille', { role: 'famille', name: 'Famille' }),
    src('feries', { role: 'ignore', name: 'Jours fériés' }),
];

// titres
assert.strictEqual(
    normalizeTitle('[LeHibou] Échange client!'),
    'echange client',
);
assert.strictEqual(normalizeTitle('  Point   d’équipe… '), 'point d equipe');
for (const t of [
    'Événement pro',
    'Occupé',
    'busy',
    'Pas disponible',
    'Tentative',
    'Provisoire',
    '',
    '   ',
    '(Sans titre)',
    'Professional meeting',
])
    assert.ok(isGenericTitle(t), `générique : « ${t} »`);
assert.ok(!isGenericTitle('Entrevue Airbus géo (sur site)'));

// créneau
const a = occ({ sourceId: 'outlook-pro', title: 'Événement pro' });
const airbus = occ({
    sourceId: 'calendrier',
    title: 'Entrevue Airbus géo (sur site)',
    location: 'Toulouse, site Airbus',
    description: 'Badge à l’accueil',
    eventId: 'gev1',
});
assert.ok(sameSlot(a, airbus));
assert.ok(
    !sameSlot(a, occ({ sourceId: 'calendrier', title: 'x', durationMin: 30 })),
);
assert.ok(
    !sameSlot(
        occ({ sourceId: 'x', title: 'x', allDay: true }),
        occ({ sourceId: 'y', title: 'x' }),
    ),
);
assert.ok(
    sameSlot(
        occ({ sourceId: 'x', title: 'x', allDay: true, endDate: null }),
        occ({ sourceId: 'y', title: 'x', allDay: true, endDate: '2026-12-01' }),
    ),
    'endDate null ≡ même jour',
);
assert.ok(mergeable(a, airbus));
assert.ok(!mergeable(a, { ...a, key: 'other' }), 'même source');

// 1. générique + vrai titre → un événement, titre Airbus, rôle pro
{
    const out = mergeOccurrences([a, airbus], sources, []);
    assert.strictEqual(out.length, 1);
    const u = out[0];
    assert.strictEqual(u.title, 'Entrevue Airbus géo (sur site)');
    assert.deepStrictEqual(u.sourceIds, ['outlook-pro', 'calendrier']);
    assert.strictEqual(u.role, 'pro');
    assert.strictEqual(u.winner.key, airbus.key);
    assert.strictEqual(u.location, 'Toulouse, site Airbus');
    assert.strictEqual(u.description, 'Badge à l’accueil');
    assert.strictEqual(u.members.length, 2);
    assert.strictEqual(u.key, unifiedKey([a.key, airbus.key]));
    assert.strictEqual(u.key.length, 16);
}

// 2. titres presque identiques
{
    const x = occ({
        sourceId: 'calendrier',
        title: '[LeHibou] Échange client',
    });
    const y = occ({ sourceId: 'perso', title: 'échange client!' });
    assert.strictEqual(mergeOccurrences([x, y], sources, []).length, 1);
    // inclusion (≥ 4 caractères)
    const z = occ({
        sourceId: 'perso',
        title: 'Échange client Airbus Toulouse',
    });
    assert.strictEqual(mergeOccurrences([x, z], sources, []).length, 1);
    assert.strictEqual(
        mergeOccurrences([x, z], sources, [])[0].title,
        'Échange client Airbus Toulouse',
        'non générique le plus long',
    );
}

// 3. deux réunions distinctes au même créneau → séparées
{
    const p = occ({ sourceId: 'calendrier', title: 'Point Airbus' });
    const d = occ({ sourceId: 'perso', title: 'Dentiste' });
    assert.strictEqual(mergeOccurrences([p, d], sources, []).length, 2);
}

// 4. même créneau, fin différente → deux
{
    const g = occ({
        sourceId: 'outlook-pro',
        title: 'Occupé',
        durationMin: 90,
    });
    assert.strictEqual(mergeOccurrences([g, airbus], sources, []).length, 2);
}

// 5. deux événements d'une même source + un générique d'une autre :
//    le générique ne rejoint que l'un d'eux (jamais les deux)
{
    const r1 = occ({ sourceId: 'calendrier', title: 'Réunion A' });
    const r2 = occ({ sourceId: 'calendrier', title: 'Réunion B' });
    const out = mergeOccurrences([r1, a, r2], sources, []);
    assert.strictEqual(out.length, 2);
    const merged = out.find((u) => u.members.length === 2)!;
    assert.ok(merged, 'un groupe de deux');
    assert.deepStrictEqual(
        merged.sourceIds.sort(),
        ['calendrier', 'outlook-pro'].sort(),
    );
    assert.ok(
        out.every(
            (u) =>
                new Set(u.members.map((m) => m.sourceId)).size ===
                u.members.length,
        ),
    );
    // et même par une troisième source (transitivité refusée)
    const third = occ({ sourceId: 'perso', title: 'Busy' });
    const out3 = mergeOccurrences([r1, a, r2, third], sources, []);
    assert.ok(
        out3.every(
            (u) =>
                u.members.filter((m) => m.sourceId === 'calendrier').length <=
                1,
        ),
    );
}

// 6. paire « ne pas fusionner »
{
    const out = mergeOccurrences([a, airbus], sources, [
        { id: 'um-1', a: airbus.key, b: a.key, date: a.date },
    ]);
    assert.strictEqual(out.length, 2);
}

// 7. triple de trois sources → un événement
{
    const b = occ({ sourceId: 'perso', title: 'Occupé' });
    const out = mergeOccurrences([b, a, airbus], sources, []);
    assert.strictEqual(out.length, 1);
    assert.deepStrictEqual(out[0].sourceIds, [
        'perso',
        'outlook-pro',
        'calendrier',
    ]);
    assert.strictEqual(out[0].title, 'Entrevue Airbus géo (sur site)');
    // triple avec un « ne pas fusionner » entre deux membres : jamais réunis
    const out2 = mergeOccurrences([b, a, airbus], sources, [
        { id: 'um-2', a: b.key, b: airbus.key, date: a.date },
    ]);
    assert.ok(
        out2.every(
            (u) =>
                !(
                    u.members.some((m) => m.key === b.key) &&
                    u.members.some((m) => m.key === airbus.key)
                ),
        ),
    );
}

// 8. rôles
{
    const fam = occ({
        sourceId: 'famille',
        title: 'Anniversaire Léa',
        allDay: true,
    });
    const per = occ({
        sourceId: 'perso',
        title: 'anniversaire lea',
        allDay: true,
    });
    const out = mergeOccurrences([fam, per], sources, []);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].role, 'perso');
    assert.strictEqual(out[0].allDay, true);

    const ferie = occ({ sourceId: 'feries', title: 'Noël', allDay: true });
    const conge = occ({ sourceId: 'perso', title: 'Congés', allDay: true });
    // ni générique ni similaire : Noël et Congés restent séparés…
    assert.strictEqual(mergeOccurrences([ferie, conge], sources, []).length, 2);
    // …mais un férié générique fusionné avec un congé perso compte comme perso
    const busy = occ({ sourceId: 'feries', title: 'Occupé', allDay: true });
    const m = mergeOccurrences([busy, conge], sources, []);
    assert.strictEqual(m.length, 1);
    assert.strictEqual(m[0].role, 'perso');
    assert.strictEqual(m[0].title, 'Congés');
}

// 9. clé indépendante de l'ordre ; « abc » / « abcd » pas par inclusion
assert.strictEqual(unifiedKey(['x', 'y', 'z']), unifiedKey(['z', 'x', 'y']));
assert.notStrictEqual(unifiedKey(['x']), unifiedKey(['y']));
assert.strictEqual(
    mergeOccurrences(
        [
            occ({ sourceId: 'perso', title: 'abc' }),
            occ({ sourceId: 'calendrier', title: 'abcd' }),
        ],
        sources,
        [],
    ).length,
    2,
);
assert.strictEqual(
    mergeOccurrences(
        [
            occ({ sourceId: 'perso', title: 'abc' }),
            occ({ sourceId: 'calendrier', title: 'ABC.' }),
        ],
        sources,
        [],
    ).length,
    1,
    'égalité après normalisation',
);

// 10. singleton : clé = unifiedKey([key]), tri date / journée entière / heure
{
    const t1 = occ({ sourceId: 'perso', title: 'Tard', start: '18:00' });
    const t0 = occ({ sourceId: 'perso', title: 'Tôt', start: '08:00' });
    const ad = occ({ sourceId: 'perso', title: 'Jour', allDay: true });
    const prev = occ({
        sourceId: 'perso',
        title: 'Veille',
        date: '2026-11-30',
    });
    const out = mergeOccurrences([t1, t0, ad, prev], sources, []);
    assert.deepStrictEqual(
        out.map((u) => u.title),
        ['Veille', 'Jour', 'Tôt', 'Tard'],
    );
    assert.strictEqual(out[2].key, unifiedKey([t0.key]));
    assert.deepStrictEqual(out[2].sourceIds, ['perso']);
}

// 11. meetLink / ruleId = premier non nul (gagnant d'abord) ; lieu le plus long
{
    const w = occ({
        sourceId: 'calendrier',
        title: 'Revue projet',
        location: 'Teams',
    });
    const g = occ({
        sourceId: 'outlook-pro',
        title: 'Busy',
        location: 'Microsoft Teams Meeting',
        meetLink: 'https://teams.microsoft.com/l/x',
    });
    const [u] = mergeOccurrences([w, g], sources, []);
    assert.strictEqual(u.title, 'Revue projet');
    assert.strictEqual(u.location, 'Microsoft Teams Meeting');
    assert.strictEqual(u.meetLink, 'https://teams.microsoft.com/l/x');
    assert.strictEqual(u.ruleId, null);
}

// 12. un générique ne fait pas le pont entre deux vrais titres différents
{
    const airbus = occ({ sourceId: 'calendrier', title: 'Point Airbus' });
    const busy = occ({ sourceId: 'outlook-pro', title: 'Événement pro' });
    const dentiste = occ({ sourceId: 'perso', title: 'Dentiste' });
    for (const input of [
        [airbus, busy, dentiste],
        [dentiste, busy, airbus],
    ]) {
        const out = mergeOccurrences(input, sources, []);
        assert.strictEqual(out.length, 2);
        assert.deepStrictEqual(out.map((u) => u.title).sort(), [
            'Dentiste',
            'Point Airbus',
        ]);
        for (const u of out)
            assert.ok(u.members.length <= 2, 'jamais les trois ensemble');
    }
    const den = mergeOccurrences([airbus, busy, dentiste], sources, []).find(
        (u) => u.title === 'Dentiste',
    )!;
    assert.deepStrictEqual(
        den.members.map((m) => m.title),
        ['Dentiste'],
    );
    // un titre proche, lui, rejoint le groupe malgré le générique
    const airbus2 = occ({ sourceId: 'famille', title: '[Pro] Point Airbus' });
    const out = mergeOccurrences([airbus, busy, airbus2], sources, []);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].members.length, 3);
}

console.log('merge.test.ts OK');
