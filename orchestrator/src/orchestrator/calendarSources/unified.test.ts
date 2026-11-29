// Plan d'écriture de « Unifié » (pur) et événements voulus.
import assert from 'assert';
import { mergeOccurrences } from './merge';
import { occ, src } from './testUtil';
import { desiredFor, planUnified, UnifiedDesired } from './unified';
import type { UnifiedTaggedEvent } from './unified';

const now = new Date(2026, 10, 28, 10, 0);
const opts = { instance: 'prod', frozen: [] as string[] };

function want(p: Partial<UnifiedDesired> & { key: string }): UnifiedDesired {
    return {
        title: 'Point',
        date: '2026-12-01',
        endDate: null,
        allDay: false,
        start: '14:00',
        durationMin: 60,
        location: null,
        description: 'Sources : Perso',
        sourceIds: ['perso'],
        ...p,
    };
}

function tagged(
    p: Partial<UnifiedTaggedEvent> & { yuiUnified: string },
): UnifiedTaggedEvent {
    return {
        id: `ev-${p.yuiUnified}`,
        calendarId: 'unified@group',
        title: 'Point',
        date: '2026-12-01',
        endDate: null,
        allDay: false,
        start: '14:00',
        durationMin: 60,
        location: null,
        description: 'Sources : Perso',
        yuiInstance: 'prod',
        yuiSources: ['perso'],
        ...p,
    };
}

// Absent → créé.
{
    const p = planUnified([want({ key: 'k1' })], [], now, opts);
    assert.strictEqual(p.create.length, 1);
    assert.strictEqual(p.create[0].key, 'k1');
    assert.deepStrictEqual([p.update.length, p.remove.length], [0, 0]);
}

// Identique → rien (lieu null ≡ '').
{
    const p = planUnified(
        [want({ key: 'k1', location: null })],
        [tagged({ yuiUnified: 'k1', location: '' as unknown as null })],
        now,
        opts,
    );
    assert.deepStrictEqual(
        [p.create.length, p.update.length, p.remove.length],
        [0, 0, 0],
    );
}

// Titre modifié à la main dans Google → réécrit.
{
    const p = planUnified(
        [want({ key: 'k1' })],
        [tagged({ yuiUnified: 'k1', title: 'Mon titre à moi' })],
        now,
        opts,
    );
    assert.strictEqual(p.update.length, 1);
    assert.strictEqual(p.update[0].want.title, 'Point');
    assert.strictEqual(p.update[0].event.id, 'ev-k1');
}

// Source déplacée (heure, date, description) → mise à jour.
{
    for (const change of [
        { start: '15:00' },
        { date: '2026-12-02' },
        { durationMin: 30 },
        { description: 'autre\n\nSources : Perso' },
        { location: 'Salle 2' },
        { allDay: true, start: null, durationMin: null },
    ] as Partial<UnifiedDesired>[]) {
        const p = planUnified(
            [want({ key: 'k1', ...change })],
            [tagged({ yuiUnified: 'k1' })],
            now,
            opts,
        );
        assert.strictEqual(p.update.length, 1, JSON.stringify(change));
        assert.deepStrictEqual([p.create.length, p.remove.length], [0, 0]);
    }
}

// Disparu des sources → retiré.
{
    const existing = [tagged({ yuiUnified: 'gone' })];
    assert.strictEqual(
        planUnified([], existing, now, opts).remove[0].id,
        'ev-gone',
    );
}

// Retraits PAR SOURCE : une source en panne (ou jamais lue) gèle seulement
// les événements dont elle est membre ; les autres partent normalement.
{
    const existing = [
        tagged({ yuiUnified: 'healthy', yuiSources: ['perso'] }),
        tagged({ yuiUnified: 'broken', yuiSources: ['outlook'] }),
        tagged({ yuiUnified: 'mixed', yuiSources: ['perso', 'outlook'] }),
    ];
    const p = planUnified([], existing, now, { ...opts, frozen: ['outlook'] });
    assert.deepStrictEqual(
        p.remove.map((e) => e.yuiUnified),
        ['healthy'],
    );
    // Rien de gelé : tout part.
    assert.strictEqual(planUnified([], existing, now, opts).remove.length, 3);
    // Événement d'avant `yuiSources` (sources inconnues) : gelé dès qu'une
    // source est gelée, retiré sinon.
    const legacy = [tagged({ yuiUnified: 'legacy', yuiSources: null })];
    assert.strictEqual(
        planUnified([], legacy, now, { ...opts, frozen: ['outlook'] }).remove
            .length,
        0,
    );
    assert.strictEqual(planUnified([], legacy, now, opts).remove.length, 1);
    // Et il reçoit ses sources à la première mise à jour (même s'il est identique).
    const up = planUnified([want({ key: 'legacy' })], legacy, now, opts);
    assert.strictEqual(up.update.length, 1);
    assert.deepStrictEqual(up.update[0].want.sourceIds, ['perso']);
}

// Passé et minuté du jour commencé : intouchables. Une journée entière qui
// couvre encore aujourd'hui reste modifiable et supprimable.
{
    const existing = [
        tagged({ yuiUnified: 'past', date: '2026-11-27', title: 'X' }),
        tagged({
            yuiUnified: 'todayAllDay',
            date: '2026-11-28',
            allDay: true,
            start: null,
            durationMin: null,
        }),
        tagged({ yuiUnified: 'started', date: '2026-11-28', start: '09:00' }),
        tagged({
            yuiUnified: 'pastLeave',
            date: '2026-11-20',
            endDate: '2026-11-27',
            allDay: true,
            start: null,
            durationMin: null,
        }),
    ];
    // Non voulus : seule la journée entière du jour part.
    const p1 = planUnified([], existing, now, opts);
    assert.deepStrictEqual(
        p1.remove.map((e) => e.yuiUnified),
        ['todayAllDay'],
    );
    const p2 = planUnified(
        [
            want({ key: 'past', date: '2026-11-27', title: 'Y' }),
            want({ key: 'started', date: '2026-11-28', start: '09:30' }),
            want({
                key: 'pastLeave',
                date: '2026-11-20',
                endDate: '2026-11-26',
                allDay: true,
                start: null,
                durationMin: null,
            }),
        ],
        existing,
        now,
        opts,
    );
    assert.strictEqual(p2.update.length, 0);
    assert.strictEqual(p2.create.length, 0);
    // Un minuté du jour pas encore commencé reste modifiable.
    const p3 = planUnified(
        [want({ key: 'later', date: '2026-11-28', start: '16:00' })],
        [tagged({ yuiUnified: 'later', date: '2026-11-28', start: '15:00' })],
        now,
        opts,
    );
    assert.strictEqual(p3.update.length, 1);
}

// Congé commencé (25/11 → 30/11, aujourd'hui 28/11) : raccourci → mis à jour,
// même raccourci à hier ; annulé → retiré.
{
    const leave = (p: Partial<UnifiedTaggedEvent> = {}) =>
        tagged({
            yuiUnified: 'leave',
            title: 'Congés',
            date: '2026-11-25',
            endDate: '2026-11-30',
            allDay: true,
            start: null,
            durationMin: null,
            ...p,
        });
    const wantLeave = (endDate: string | null) =>
        want({
            key: 'leave',
            title: 'Congés',
            date: '2026-11-25',
            endDate,
            allDay: true,
            start: null,
            durationMin: null,
        });
    for (const end of ['2026-11-28', '2026-11-27']) {
        const p = planUnified([wantLeave(end)], [leave()], now, opts);
        assert.strictEqual(p.update.length, 1, end);
        assert.strictEqual(p.update[0].want.endDate, end);
        assert.deepStrictEqual([p.create.length, p.remove.length], [0, 0]);
    }
    assert.strictEqual(
        planUnified([wantLeave('2026-11-30')], [leave()], now, opts).update
            .length,
        0,
    );
    const gone = planUnified([], [leave()], now, opts);
    assert.deepStrictEqual(
        gone.remove.map((e) => e.yuiUnified),
        ['leave'],
    );
    // Absent de « Unifié » (sa clé a changé : fusion, nouvelle source) : posé,
    // sinon le retrait de l'ancienne clé le ferait disparaître.
    const fresh = planUnified([wantLeave('2026-11-30')], [], now, opts);
    assert.strictEqual(fresh.create.length, 1);
    // Entièrement passé : jamais posé.
    assert.strictEqual(
        planUnified([wantLeave('2026-11-27')], [], now, opts).create.length,
        0,
    );
    // Commencé hier, une seule journée de plus (endDate = aujourd'hui) : ouvert.
    assert.strictEqual(
        planUnified(
            [],
            [leave({ date: '2026-11-27', endDate: '2026-11-28' })],
            now,
            opts,
        ).remove.length,
        1,
    );
}

// Voulu dans le passé ou minuté du jour déjà commencé : jamais créé.
{
    const p = planUnified(
        [
            want({ key: 'old', date: '2026-11-27' }),
            want({ key: 'started', date: '2026-11-28', start: '09:00' }),
            want({ key: 'atNow', date: '2026-11-28', start: '10:00' }),
            want({ key: 'soon', date: '2026-11-28', start: '10:01' }),
        ],
        [],
        now,
        opts,
    );
    assert.deepStrictEqual(
        p.create.map((c) => c.key),
        ['soon'],
    );
}

// Journée entière d'aujourd'hui absente : posée (comme les règles d'agenda).
{
    const p = planUnified(
        [
            want({
                key: 'ferie',
                date: '2026-11-28',
                allDay: true,
                start: null,
                durationMin: null,
            }),
        ],
        [],
        now,
        opts,
    );
    assert.strictEqual(p.create.length, 1);
}

// Événement d'une autre instance : jamais touché, même orphelin ou en doublon.
{
    const p = planUnified(
        [want({ key: 'k1' })],
        [
            tagged({ yuiUnified: 'orphan', yuiInstance: 'dev' }),
            tagged({ yuiUnified: 'k1', yuiInstance: 'dev', id: 'dev-k1' }),
            tagged({ yuiUnified: 'none', yuiInstance: null }),
        ],
        now,
        opts,
    );
    assert.strictEqual(p.remove.length, 0);
    assert.strictEqual(p.update.length, 0);
    // Le nôtre manque : créé (celui du dev ne compte pas).
    assert.strictEqual(p.create.length, 1);
}

// Doublon d'une clé → on garde celui qui correspond, on retire les autres.
{
    const p = planUnified(
        [want({ key: 'k1' })],
        [
            tagged({ yuiUnified: 'k1', id: 'a', title: 'Faux' }),
            tagged({ yuiUnified: 'k1', id: 'b' }),
            tagged({ yuiUnified: 'k1', id: 'c', start: '08:00' }),
        ],
        now,
        opts,
    );
    assert.deepStrictEqual(p.remove.map((e) => e.id).sort(), ['a', 'c']);
    assert.strictEqual(p.update.length, 0);
    assert.strictEqual(p.create.length, 0);
}

// Doublon dont un exemplaire est verrouillé : les ouverts partent.
{
    const p = planUnified(
        [want({ key: 'k1', date: '2026-11-28', start: '09:00' })],
        [
            tagged({
                yuiUnified: 'k1',
                id: 'a',
                date: '2026-11-28',
                start: '09:00',
            }),
            tagged({ yuiUnified: 'k1', id: 'b', date: '2026-11-29' }),
        ],
        now,
        opts,
    );
    assert.deepStrictEqual(
        p.remove.map((e) => e.id),
        ['b'],
    );
    assert.strictEqual(p.create.length, 0);
}

// Au-delà de l'horizon : ni créé, ni retiré.
{
    const p = planUnified(
        [want({ key: 'far', date: '2027-03-30' })],
        [tagged({ yuiUnified: 'farOld', date: '2027-03-30' })],
        now,
        opts,
    );
    assert.deepStrictEqual(
        [p.create.length, p.update.length, p.remove.length],
        [0, 0, 0],
    );
    // Dernier jour de l'horizon (28/11 + 92 = 28/02) : inclus.
    const p2 = planUnified(
        [want({ key: 'edge', date: '2027-02-28' })],
        [],
        now,
        opts,
    );
    assert.strictEqual(p2.create.length, 1);
}

// desiredFor : filtre copyToUnified, ligne « Sources : … », formes normalisées.
{
    const sources = [
        src('outlook', { name: 'Outlook pro', role: 'pro' }),
        src('perso', { name: 'Perso', kind: 'google' }),
        src('weeks', { name: 'Numéros de semaine', copyToUnified: false }),
        src('mixed', { name: 'Mixte', copyToUnified: false }),
    ];
    const occs = [
        occ({
            sourceId: 'outlook',
            title: 'Événement pro',
            location: 'Teams',
        }),
        occ({
            sourceId: 'perso',
            title: 'Point Airbus',
            description: 'Ordre du jour',
            eventId: 'g1',
        }),
        occ({
            sourceId: 'weeks',
            title: 'Semaine 49',
            allDay: true,
            date: '2026-11-30',
        }),
        // Fusionné avec une source recopiée : part dans « Unifié ».
        occ({ sourceId: 'mixed', title: 'Dentiste', start: '18:00' }),
        occ({ sourceId: 'outlook', title: 'Occupé', start: '18:00' }),
        occ({
            sourceId: 'perso',
            title: 'Vacances',
            allDay: true,
            date: '2026-12-20',
            endDate: '2026-12-24',
            eventId: 'g2',
        }),
        occ({
            sourceId: 'perso',
            title: 'Sans fin',
            start: '20:00',
            durationMin: null,
            eventId: 'g3',
        }),
    ];
    const events = mergeOccurrences(occs, sources, []);
    const d = desiredFor(events, sources);
    const titles = d.map((x) => x.title).sort();
    assert.deepStrictEqual(titles, [
        'Dentiste',
        'Point Airbus',
        'Sans fin',
        'Vacances',
    ]);
    const airbus = d.find((x) => x.title === 'Point Airbus')!;
    assert.strictEqual(
        airbus.description,
        'Ordre du jour\n\nSources : Outlook pro, Perso',
    );
    assert.strictEqual(airbus.location, 'Teams');
    assert.deepStrictEqual(airbus.sourceIds, ['outlook', 'perso']);
    assert.strictEqual(
        airbus.key,
        events.find((e) => e.title === 'Point Airbus')!.key,
    );
    const dentiste = d.find((x) => x.title === 'Dentiste')!;
    assert.strictEqual(dentiste.description, 'Sources : Outlook pro, Mixte');
    const vac = d.find((x) => x.title === 'Vacances')!;
    assert.deepStrictEqual(
        [vac.allDay, vac.date, vac.endDate, vac.start, vac.durationMin],
        [true, '2026-12-20', '2026-12-24', null, null],
    );
    // Minuté sans durée : 0 (Google le relit ainsi, pas de mise à jour sans fin).
    assert.strictEqual(d.find((x) => x.title === 'Sans fin')!.durationMin, 0);
}

// desiredFor : titre vide → « (Sans titre) » (ce que Google relit).
{
    const sources = [src('a')];
    const d = desiredFor(
        mergeOccurrences([occ({ sourceId: 'a', title: '' })], sources, []),
        sources,
    );
    assert.strictEqual(d[0].title, '(Sans titre)');
}

console.log('calendarSources/unified OK');
