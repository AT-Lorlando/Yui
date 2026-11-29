// Lecture ICS : fuseaux (IANA et Windows), récurrences à travers les
// changements d'heure, EXDATE, RECURRENCE-ID, annulations, journées entières.
import assert from 'assert';
import { WINDOWS_ZONES, parseIcs } from './ics';

function cal(...events: string[]): string {
    return [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Test//FR',
        ...events,
        'END:VCALENDAR',
        '',
    ].join('\r\n');
}

function vevent(lines: string[]): string {
    return [
        'BEGIN:VEVENT',
        'DTSTAMP:20261101T000000Z',
        ...lines,
        'END:VEVENT',
    ].join('\r\n');
}

assert.strictEqual(WINDOWS_ZONES['Romance Standard Time'], 'Europe/Paris');
assert.strictEqual(WINDOWS_ZONES['Eastern Standard Time'], 'America/New_York');
assert.strictEqual(WINDOWS_ZONES['W. Europe Standard Time'], 'Europe/Berlin');
assert.strictEqual(WINDOWS_ZONES['GMT Standard Time'], 'Europe/London');
assert.strictEqual(
    WINDOWS_ZONES['Pacific Standard Time'],
    'America/Los_Angeles',
);
assert.strictEqual(WINDOWS_ZONES['UTC'], 'UTC');

// --- Événement simple, fuseau Windows ---
{
    const occ = parseIcs(
        cal(
            vevent([
                'UID:one@test',
                'SUMMARY;LANGUAGE=fr-FR:Entrevue Airbus',
                'LOCATION:Microsoft Teams',
                'DESCRIPTION:Ligne 1\\nLigne 2',
                'DTSTART;TZID=Romance Standard Time:20261203T140000',
                'DTEND;TZID=Romance Standard Time:20261203T150000',
            ]),
        ),
        'pro',
        '2026-12-01',
        '2026-12-31',
    );
    assert.strictEqual(occ.length, 1);
    const o = occ[0];
    assert.strictEqual(o.date, '2026-12-03');
    assert.strictEqual(o.start, '14:00');
    assert.strictEqual(o.durationMin, 60);
    assert.strictEqual(o.allDay, false);
    assert.strictEqual(o.endDate, null);
    assert.strictEqual(o.title, 'Entrevue Airbus');
    assert.strictEqual(o.location, 'Microsoft Teams');
    assert.ok(o.description?.includes('Ligne 1'));
    assert.strictEqual(o.key, 'ics:pro:one@test');
    assert.strictEqual(o.sourceId, 'pro');
    assert.strictEqual(o.eventId, null);
    assert.strictEqual(o.ruleId, null);
    assert.strictEqual(o.yuiInstance, null);
    assert.strictEqual(o.yuiUnified, false);
}
// Fuseau Windows entre guillemets
{
    const occ = parseIcs(
        cal(
            vevent([
                'UID:q@test',
                'SUMMARY:Q',
                'DTSTART;TZID="Romance Standard Time":20261203T140000',
                'DTEND;TZID="Romance Standard Time":20261203T143000',
            ]),
        ),
        'pro',
        '2026-12-01',
        '2026-12-31',
    );
    assert.strictEqual(occ[0].start, '14:00');
    assert.strictEqual(occ[0].durationMin, 30);
}
// UTC
{
    const occ = parseIcs(
        cal(
            vevent([
                'UID:z@test',
                'SUMMARY:Z',
                'DTSTART:20261203T130000Z',
                'DTEND:20261203T140000Z',
            ]),
        ),
        's',
        '2026-12-01',
        '2026-12-31',
    );
    assert.strictEqual(occ[0].start, '14:00');
    assert.strictEqual(occ[0].date, '2026-12-03');
}
// Heure flottante = Europe/Paris ; sans DTEND ni DURATION → 0 min
{
    const occ = parseIcs(
        cal(vevent(['UID:f@test', 'SUMMARY:F', 'DTSTART:20260701T093000'])),
        's',
        '2026-07-01',
        '2026-07-01',
    );
    assert.strictEqual(occ[0].start, '09:30');
    assert.strictEqual(occ[0].durationMin, 0);
}
// DURATION
{
    const occ = parseIcs(
        cal(
            vevent([
                'UID:d@test',
                'SUMMARY:D',
                'DTSTART;TZID=Europe/Paris:20261203T100000',
                'DURATION:PT45M',
            ]),
        ),
        's',
        '2026-12-01',
        '2026-12-31',
    );
    assert.strictEqual(occ[0].durationMin, 45);
}

// --- Hebdo lundi 09:00 Paris à travers le passage à l'heure d'hiver (25/10) ---
{
    const occ = parseIcs(
        cal(
            vevent([
                'UID:weekly@test',
                'SUMMARY:Point lundi',
                'DTSTART;TZID=Europe/Paris:20261019T090000',
                'DTEND;TZID=Europe/Paris:20261019T093000',
                'RRULE:FREQ=WEEKLY;BYDAY=MO',
            ]),
        ),
        'perso',
        '2026-10-19',
        '2026-11-02',
    );
    assert.deepStrictEqual(
        occ.map((o) => [o.date, o.start]),
        [
            ['2026-10-19', '09:00'],
            ['2026-10-26', '09:00'],
            ['2026-11-02', '09:00'],
        ],
    );
    assert.ok(occ.every((o) => o.durationMin === 30));
    assert.deepStrictEqual(
        occ.map((o) => o.key),
        [
            'ics:perso:weekly@test:20261019T0900',
            'ics:perso:weekly@test:20261026T0900',
            'ics:perso:weekly@test:20261102T0900',
        ],
    );
}
// Même chose en fuseau Windows
{
    const occ = parseIcs(
        cal(
            vevent([
                'UID:weeklyw@test',
                'SUMMARY:Point lundi',
                'DTSTART;TZID=Romance Standard Time:20261019T090000',
                'DTEND;TZID=Romance Standard Time:20261019T093000',
                'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=5',
            ]),
        ),
        'perso',
        '2026-10-19',
        '2026-11-02',
    );
    assert.deepStrictEqual(
        occ.map((o) => o.start),
        ['09:00', '09:00', '09:00'],
    );
}

// --- Hebdo mercredi 10:00 New York : DST US (1/11) ≠ DST UE (25/10) ---
{
    const occ = parseIcs(
        cal(
            vevent([
                'UID:ny@test',
                'SUMMARY:Call NY',
                'DTSTART;TZID=Eastern Standard Time:20261021T100000',
                'DTEND;TZID=Eastern Standard Time:20261021T110000',
                'RRULE:FREQ=WEEKLY;BYDAY=WE',
            ]),
        ),
        'pro',
        '2026-10-21',
        '2026-11-04',
    );
    assert.deepStrictEqual(
        occ.map((o) => [o.date, o.start]),
        [
            ['2026-10-21', '16:00'],
            ['2026-10-28', '15:00'],
            ['2026-11-04', '16:00'],
        ],
    );
}

// --- EXDATE et RECURRENCE-ID ---
{
    const text = cal(
        vevent([
            'UID:daily@test',
            'SUMMARY:Stand-up',
            'DTSTART;TZID=Europe/Paris:20261207T090000',
            'DTEND;TZID=Europe/Paris:20261207T091500',
            'RRULE:FREQ=DAILY;COUNT=5',
            'EXDATE;TZID=Europe/Paris:20261208T090000',
        ]),
        vevent([
            'UID:daily@test',
            'SUMMARY:Stand-up décalé',
            'RECURRENCE-ID;TZID=Europe/Paris:20261209T090000',
            'DTSTART;TZID=Europe/Paris:20261209T110000',
            'DTEND;TZID=Europe/Paris:20261209T111500',
        ]),
        vevent([
            'UID:daily@test',
            'SUMMARY:Stand-up',
            'STATUS:CANCELLED',
            'RECURRENCE-ID;TZID=Europe/Paris:20261210T090000',
            'DTSTART;TZID=Europe/Paris:20261210T090000',
            'DTEND;TZID=Europe/Paris:20261210T091500',
        ]),
    );
    const occ = parseIcs(text, 'pro', '2026-12-01', '2026-12-31');
    assert.deepStrictEqual(
        occ.map((o) => [o.date, o.start, o.title]),
        [
            ['2026-12-07', '09:00', 'Stand-up'],
            ['2026-12-09', '11:00', 'Stand-up décalé'],
            ['2026-12-11', '09:00', 'Stand-up'],
        ],
    );
    const moved = occ[1];
    assert.ok(moved.key.endsWith('T0900'), moved.key);
    assert.strictEqual(moved.key, 'ics:pro:daily@test:20261209T0900');
}
// Événement unique déplacé (14:00 → 16:00, même UID) : même identité, pour
// que le connecteur annonce « déplacé » et non « annulé » + « nouveau ».
{
    const at = (h: string) =>
        parseIcs(
            cal(
                vevent([
                    'UID:move@test',
                    'SUMMARY:Point',
                    `DTSTART;TZID=Europe/Paris:20261203T${h}0000`,
                    `DTEND;TZID=Europe/Paris:20261203T${h}3000`,
                ]),
            ),
            'pro',
            '2026-12-01',
            '2026-12-31',
        )[0];
    const before = at('14');
    const after = at('16');
    assert.strictEqual(after.start, '16:00');
    assert.strictEqual(before.key, 'ics:pro:move@test');
    assert.strictEqual(after.key, before.key);
}
// Modification orpheline (RECURRENCE-ID sans série dans le flux) : garde le
// début d'origine, comme l'instance de la série qu'elle remplace.
{
    const occ = parseIcs(
        cal(
            vevent([
                'UID:orphan@test',
                'SUMMARY:Stand-up décalé',
                'RECURRENCE-ID;TZID=Europe/Paris:20261209T090000',
                'DTSTART;TZID=Europe/Paris:20261209T110000',
                'DTEND;TZID=Europe/Paris:20261209T111500',
            ]),
        ),
        'pro',
        '2026-12-01',
        '2026-12-31',
    );
    assert.strictEqual(occ.length, 1);
    assert.strictEqual(occ[0].key, 'ics:pro:orphan@test:20261209T0900');
}
// 00:30 Paris : la date UTC de l'EXDATE est la veille ; UNTIL en UTC inclusif
{
    const occ = parseIcs(
        cal(
            vevent([
                'UID:late@test',
                'SUMMARY:Nuit',
                'DTSTART;TZID=Europe/Paris:20261203T003000',
                'DTEND;TZID=Europe/Paris:20261203T010000',
                'RRULE:FREQ=WEEKLY;UNTIL=20261223T233000Z',
                'EXDATE:20261209T233000Z',
            ]),
        ),
        'perso',
        '2026-12-01',
        '2026-12-31',
    );
    assert.deepStrictEqual(
        occ.map((o) => [o.date, o.start]),
        [
            ['2026-12-03', '00:30'],
            ['2026-12-17', '00:30'],
            ['2026-12-24', '00:30'],
        ],
    );
}
// Override placé AVANT la série dans le fichier
{
    const text = cal(
        vevent([
            'UID:rev@test',
            'SUMMARY:Déplacé',
            'RECURRENCE-ID;TZID=Europe/Paris:20261209T090000',
            'DTSTART;TZID=Europe/Paris:20261209T110000',
            'DTEND;TZID=Europe/Paris:20261209T111500',
        ]),
        vevent([
            'UID:rev@test',
            'SUMMARY:Série',
            'DTSTART;TZID=Europe/Paris:20261207T090000',
            'DTEND;TZID=Europe/Paris:20261207T091500',
            'RRULE:FREQ=DAILY;COUNT=3',
        ]),
    );
    const occ = parseIcs(text, 'pro', '2026-12-01', '2026-12-31');
    assert.deepStrictEqual(
        occ.map((o) => [o.date, o.start, o.title]),
        [
            ['2026-12-07', '09:00', 'Série'],
            ['2026-12-08', '09:00', 'Série'],
            ['2026-12-09', '11:00', 'Déplacé'],
        ],
    );
}

// --- Annulé, journée entière, hors fenêtre, illisible ---
{
    const occ = parseIcs(
        cal(
            vevent([
                'UID:c@test',
                'SUMMARY:Annulé',
                'STATUS:CANCELLED',
                'DTSTART;TZID=Europe/Paris:20261203T100000',
                'DTEND;TZID=Europe/Paris:20261203T110000',
            ]),
            vevent([
                'UID:ad@test',
                'SUMMARY:Vacances',
                'DTSTART;VALUE=DATE:20261221',
                'DTEND;VALUE=DATE:20261224',
            ]),
            vevent([
                'UID:one-day@test',
                'SUMMARY:Férié',
                'DTSTART;VALUE=DATE:20261225',
                'DTEND;VALUE=DATE:20261226',
            ]),
            vevent([
                'UID:far@test',
                'SUMMARY:Loin',
                'DTSTART;TZID=Europe/Paris:20270303T100000',
                'DTEND;TZID=Europe/Paris:20270303T110000',
            ]),
        ),
        'perso',
        '2026-12-01',
        '2026-12-31',
    );
    assert.deepStrictEqual(
        occ.map((o) => o.title),
        ['Vacances', 'Férié'],
    );
    const v = occ[0];
    assert.strictEqual(v.allDay, true);
    assert.strictEqual(v.date, '2026-12-21');
    assert.strictEqual(v.endDate, '2026-12-23');
    assert.strictEqual(v.start, null);
    assert.strictEqual(v.durationMin, null);
    assert.strictEqual(v.key, 'ics:perso:ad@test');
    assert.strictEqual(occ[1].endDate, null);
}
// Un événement multi-jours commencé avant la fenêtre la recouvre → gardé
{
    const occ = parseIcs(
        cal(
            vevent([
                'UID:span@test',
                'SUMMARY:Séminaire',
                'DTSTART;VALUE=DATE:20261128',
                'DTEND;VALUE=DATE:20261203',
            ]),
        ),
        'perso',
        '2026-12-01',
        '2026-12-31',
    );
    assert.strictEqual(occ.length, 1);
    assert.strictEqual(occ[0].endDate, '2026-12-02');
}
// Journée entière récurrente (annuelle)
{
    const occ = parseIcs(
        cal(
            vevent([
                'UID:bday@test',
                'SUMMARY:Anniversaire',
                'DTSTART;VALUE=DATE:20200105',
                'DTEND;VALUE=DATE:20200106',
                'RRULE:FREQ=YEARLY',
            ]),
        ),
        'famille',
        '2026-12-01',
        '2027-02-28',
    );
    assert.deepStrictEqual(
        occ.map((o) => [o.date, o.allDay, o.endDate, o.key]),
        [['2027-01-05', true, null, 'ics:famille:bday@test:20270105']],
    );
}
// Lignes repliées (RFC 5545 §3.1)
{
    const text = cal(
        [
            'BEGIN:VEVENT',
            'UID:fold@test',
            'SUMMARY:Titre très long qui est',
            '  replié',
            'DTSTART;TZID=Romance Standard',
            '  Time:20261203T140000',
            'DTEND;TZID=Romance Standard Time:20261203T150000',
            'END:VEVENT',
        ].join('\r\n'),
    );
    const occ = parseIcs(text, 'pro', '2026-12-01', '2026-12-31');
    assert.strictEqual(occ[0].title, 'Titre très long qui est replié');
    assert.strictEqual(occ[0].start, '14:00');
}
// Plafond de 3000 occurrences par source (les plus proches gardées)
{
    const occ = parseIcs(
        cal(
            vevent([
                'UID:many@test',
                'SUMMARY:Ping',
                'DTSTART;TZID=Europe/Paris:20261201T000000',
                'DTEND;TZID=Europe/Paris:20261201T000500',
                'RRULE:FREQ=MINUTELY;INTERVAL=30',
            ]),
        ),
        's',
        '2026-12-01',
        '2027-03-01',
    );
    assert.strictEqual(occ.length, 3000);
    assert.strictEqual(occ[0].date, '2026-12-01');
    assert.strictEqual(occ[0].start, '00:00');
}

assert.throws(
    () =>
        parseIcs(
            '<html><body>Login</body></html>',
            's',
            '2026-12-01',
            '2026-12-31',
        ),
    /ICS illisible/,
);
assert.throws(
    () => parseIcs('', 's', '2026-12-01', '2026-12-31'),
    /ICS illisible/,
);

console.log('calendarSources/ics.test OK');
