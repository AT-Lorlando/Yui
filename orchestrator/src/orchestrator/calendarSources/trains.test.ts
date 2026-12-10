import assert from 'assert';
import { mergeOccurrences, UnifiedEvent } from './merge';
import { occ, src } from './testUtil';
import {
    groupTrainTrips,
    sameStation,
    trainDestination,
    tripSummary,
} from './trains';

const MAIL =
    "Pour afficher des informations détaillées… Cet événement a été créé à partir d'un e-mail que vous avez reçu dans Gmail.";
const sources = [src('perso', { kind: 'google', calendarId: 'primary' })];
const view = (...os: ReturnType<typeof occ>[]): UnifiedEvent[] =>
    mergeOccurrences(os, sources, []);
const leg = (
    title: string,
    location: string,
    start: string,
    id: string,
    date = '2026-12-07',
) =>
    occ({
        sourceId: 'perso',
        title,
        location,
        start,
        date,
        eventId: id,
        key: `g:perso:${id}`,
        description: MAIL,
    });

assert.strictEqual(trainDestination('Train to Narbonne'), 'Narbonne');
assert.strictEqual(
    trainDestination('TGV vers Paris Gare de Lyon'),
    'Paris Gare de Lyon',
);
assert.strictEqual(trainDestination('Trainspotting'), null);
assert.ok(sameStation('Lyon Part-Dieu', 'lyon part dieu'));
assert.ok(!sameStation('Lyon Part-Dieu', 'Lyon Perrache'));

// 7 décembre (réel) : réservation Lyon → Toulouse + deux billets, le dernier
// tronçon (Narbonne → Toulouse) absent de l'agenda.
{
    const out = groupTrainTrips(
        view(
            leg(
                'Train to Toulouse Matabiau',
                'Lyon Part Dieu',
                '06:40',
                'whole',
            ),
            leg(
                'Train to Montpellier Saint-Roch',
                'Lyon Part-Dieu',
                '06:40',
                'l1',
            ),
            leg('Train to Narbonne', 'Montpellier Saint-Roch', '09:28', 'l2'),
            occ({
                sourceId: 'perso',
                title: 'Dîner',
                start: '20:00',
                date: '2026-12-07',
                key: 'g:perso:diner',
            }),
        ),
    );
    assert.strictEqual(out.length, 2);
    const t = out.find((u) => u.trip)!;
    assert.ok(t.title.startsWith('Train Lyon Part'));
    assert.ok(t.title.endsWith('→ Toulouse Matabiau'));
    assert.deepStrictEqual(t.trip!.via, ['Montpellier Saint-Roch', 'Narbonne']);
    assert.strictEqual(t.start, '06:40');
    assert.strictEqual(t.trip!.arrivalUnknown, true);
    // bloc : du premier départ au dernier départ + 1 h
    assert.strictEqual(t.durationMin, 9 * 60 + 28 + 60 - (6 * 60 + 40));
    assert.strictEqual(t.members.length, 3);
    assert.match(
        t.description!,
        /correspondances à Montpellier Saint-Roch, Narbonne/,
    );
    assert.match(t.description!, /arrivée inconnue/);
    assert.ok(out.some((u) => u.title === 'Dîner'));
}

// Aller-retour le même jour : deux trajets distincts
{
    const out = groupTrainTrips(
        view(
            leg('Train to Paris Gare de Lyon', 'Lyon Part-Dieu', '07:00', 'a'),
            leg('Train to Lyon Part-Dieu', 'Paris Gare de Lyon', '18:00', 'r'),
        ),
    );
    // l'aller arrive là où part le retour : jamais relié (retour vers le départ).
    const titles = out.map((u) => u.title).sort();
    assert.deepStrictEqual(titles, [
        'Train Lyon Part-Dieu → Paris Gare de Lyon',
        'Train Paris Gare de Lyon → Lyon Part-Dieu',
    ]);
}

// Retour rapide (< 6 h) vers le départ : toujours deux trajets
{
    const out = groupTrainTrips(
        view(
            leg('Train to Mâcon', 'Lyon Part-Dieu', '07:00', 'a2'),
            leg('Train to Lyon Part-Dieu', 'Mâcon', '09:00', 'r2'),
        ),
    );
    assert.strictEqual(out.length, 2);
}

// Tronçon seul : titre clarifié, rien d'autre touché ; jours différents séparés
{
    const out = groupTrainTrips(
        view(
            leg(
                'Train to Narbonne',
                'Montpellier Saint-Roch',
                '09:28',
                'x',
                '2026-12-08',
            ),
            leg('Train to Sète', 'Narbonne', '08:00', 'y', '2026-12-09'),
        ),
    );
    assert.deepStrictEqual(
        out.map((u) => u.title),
        ['Train Montpellier Saint-Roch → Narbonne', 'Train Narbonne → Sète'],
    );
    assert.match(tripSummary(out[0].trip!), /^Trajet en train : départ 09:28/);
}

// Pas de lieu, journée entière ou règle : pas un tronçon
{
    const evs = view(
        occ({ sourceId: 'perso', title: 'Train to Paris', key: 'g:perso:np' }),
    );
    assert.strictEqual(groupTrainTrips(evs)[0].title, 'Train to Paris');
}

console.log('calendarSources/trains.test OK');
