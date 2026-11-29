// Fuseaux Outlook « Customized Time Zone » (TZID non IANA, absent des tables
// Windows, avec un bloc VTIMEZONE) : le résultat ne dépend JAMAIS du fuseau du
// process. node-ical les lit sinon dans le fuseau du serveur (moment.tz.guess).
// Fuseau du process forcé AVANT toute lecture (node-ical le mémorise) ; lancer
// aussi avec TZ=UTC / TZ=America/Los_Angeles en ligne de commande.
process.env.TZ = process.env.TZ || 'America/Los_Angeles';

import assert from 'assert';
import { parseIcs } from './ics';

function vtimezone(tzid: string, std: string, dst: string | null): string[] {
    const lines = [
        'BEGIN:VTIMEZONE',
        `TZID:${tzid}`,
        'BEGIN:STANDARD',
        'DTSTART:16010101T030000',
        `TZOFFSETFROM:${dst ?? std}`,
        `TZOFFSETTO:${std}`,
        ...(dst ? ['RRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=10'] : []),
        'END:STANDARD',
    ];
    if (dst)
        lines.push(
            'BEGIN:DAYLIGHT',
            'DTSTART:16010101T020000',
            `TZOFFSETFROM:${std}`,
            `TZOFFSETTO:${dst}`,
            'RRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=3',
            'END:DAYLIGHT',
        );
    lines.push('END:VTIMEZONE');
    return lines;
}

function cal(zones: string[][], events: string[][]): string {
    return [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:Microsoft Exchange Server 2010',
        ...zones.flat(),
        ...events.flatMap((e) => [
            'BEGIN:VEVENT',
            'DTSTAMP:20261101T000000Z',
            ...e,
            'END:VEVENT',
        ]),
        'END:VCALENDAR',
        '',
    ].join('\r\n');
}

// CET/CEST personnalisé : lu comme Paris, hiver comme été, et une récurrence
// garde son heure murale à travers le changement d'heure.
{
    const occ = parseIcs(
        cal(
            [vtimezone('Customized Time Zone', '+0100', '+0200')],
            [
                [
                    'UID:hiver@test',
                    'SUMMARY:Point hiver',
                    'DTSTART;TZID="Customized Time Zone":20261203T140000',
                    'DTEND;TZID="Customized Time Zone":20261203T150000',
                ],
                [
                    'UID:serie@test',
                    'SUMMARY:Hebdo',
                    'DTSTART;TZID=Customized Time Zone:20270318T090000',
                    'DTEND;TZID=Customized Time Zone:20270318T093000',
                    'RRULE:FREQ=WEEKLY;COUNT=3',
                ],
            ],
        ),
        'pro',
        '2026-12-01',
        '2027-04-30',
    );
    const hiver = occ.find((o) => o.title === 'Point hiver')!;
    assert.deepStrictEqual(
        [hiver.date, hiver.start, hiver.durationMin],
        ['2026-12-03', '14:00', 60],
    );
    assert.deepStrictEqual(
        occ.filter((o) => o.title === 'Hebdo').map((o) => [o.date, o.start]),
        [
            ['2027-03-18', '09:00'],
            ['2027-03-25', '09:00'],
            ['2027-04-01', '09:00'],
        ],
    );
}

// Personnalisé à l'heure de New York (-0500/-0400) : 09:00 là-bas = 15:00 Paris.
{
    const occ = parseIcs(
        cal(
            [vtimezone('Customized Time Zone 1', '-0500', '-0400')],
            [
                [
                    'UID:ny@test',
                    'SUMMARY:Call NY',
                    'DTSTART;TZID=Customized Time Zone 1:20261203T090000',
                    'DTEND;TZID=Customized Time Zone 1:20261203T100000',
                ],
            ],
        ),
        'pro',
        '2026-12-01',
        '2026-12-31',
    );
    assert.deepStrictEqual(
        [occ[0].date, occ[0].start],
        ['2026-12-03', '15:00'],
    );
}

// Personnalisé sans heure d'été (+0530) : décalage fixe respecté.
{
    const occ = parseIcs(
        cal(
            [vtimezone('Customized Time Zone 2', '+0530', null)],
            [
                [
                    'UID:in@test',
                    'SUMMARY:Inde',
                    'DTSTART;TZID=Customized Time Zone 2:20261203T153000',
                    'DTEND;TZID=Customized Time Zone 2:20261203T163000',
                ],
            ],
        ),
        'pro',
        '2026-12-01',
        '2026-12-31',
    );
    assert.deepStrictEqual(
        [occ[0].date, occ[0].start],
        ['2026-12-03', '11:00'],
    );
}

// Inconnu sans VTIMEZONE : Paris, explicitement (jamais le fuseau du process).
{
    const occ = parseIcs(
        cal(
            [],
            [
                [
                    'UID:x@test',
                    'SUMMARY:Mystère',
                    'DTSTART;TZID=tzone://Microsoft/Custom:20261203T140000',
                    'DTEND;TZID=tzone://Microsoft/Custom:20261203T150000',
                ],
            ],
        ),
        'pro',
        '2026-12-01',
        '2026-12-31',
    );
    assert.deepStrictEqual(
        [occ[0].date, occ[0].start],
        ['2026-12-03', '14:00'],
    );
}

// Nom Windows connu de node-ical mais absent de notre table : toujours exact.
{
    const occ = parseIcs(
        cal(
            [vtimezone('Tokyo Standard Time', '+0900', null)],
            [
                [
                    'UID:tk@test',
                    'SUMMARY:Tokyo',
                    'DTSTART;TZID=Korea Standard Time:20261203T180000',
                    'DTEND;TZID=Korea Standard Time:20261203T190000',
                ],
            ],
        ),
        'pro',
        '2026-12-01',
        '2026-12-31',
    );
    assert.deepStrictEqual(
        [occ[0].date, occ[0].start],
        ['2026-12-03', '10:00'],
    );
}

console.log(`calendarSources/icsTz.test OK (TZ=${process.env.TZ})`);
