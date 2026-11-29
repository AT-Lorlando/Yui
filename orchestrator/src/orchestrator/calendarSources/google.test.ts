// Occurrences d'une source Google (sortie de list_calendar_events).
import assert from 'assert';
import { googleOccurrences, parseGoogleCalendars } from './google';

const payload = {
    events: [
        {
            id: 'abc123',
            title: 'Dentiste',
            status: 'confirmed',
            calendar: 'Perso',
            calendar_id: 'primary',
            all_day: false,
            date: '2026-12-03',
            start: '14:00',
            end: '14:30',
            duration_min: 30,
            location: '12 rue X',
            description: 'Apporter la carte',
            note: 'Apporter…',
            attendees: [{ name: 'Dr Who', response: 'accepted' }],
            meet_link: 'https://meet.google.com/x',
            recurring: false,
        },
        {
            id: 'rule1',
            title: 'Facture',
            all_day: true,
            date: '2026-12-31',
            yui_rule: 'facture-abcd',
            yui_instance: 'prod',
        },
        {
            id: 'multi',
            title: 'Vacances',
            all_day: true,
            date: '2026-12-21',
            end_date: '2026-12-23',
            note: 'Courte note',
        },
        {
            id: 'uni1',
            title: 'Copie',
            all_day: false,
            date: '2026-12-04',
            start: '09:00',
            duration_min: 60,
            yui_unified: 'k123',
            yui_instance: 'dev',
        },
        { id: 'gone', title: 'Annulé', cancelled: true, status: 'cancelled' },
    ],
};

const occ = googleOccurrences(payload, 'perso');
assert.deepStrictEqual(
    occ.map((o) => o.key),
    ['g:perso:abc123', 'g:perso:rule1', 'g:perso:multi', 'g:perso:uni1'],
);
const d = occ[0];
assert.deepStrictEqual(d, {
    key: 'g:perso:abc123',
    sourceId: 'perso',
    eventId: 'abc123',
    title: 'Dentiste',
    date: '2026-12-03',
    endDate: null,
    start: '14:00',
    durationMin: 30,
    allDay: false,
    location: '12 rue X',
    description: 'Apporter la carte',
    attendees: ['Dr Who'],
    meetLink: 'https://meet.google.com/x',
    ruleId: null,
    yuiInstance: null,
    yuiUnified: false,
});
assert.strictEqual(occ[1].ruleId, 'facture-abcd');
assert.strictEqual(occ[1].yuiInstance, 'prod');
assert.strictEqual(occ[1].allDay, true);
assert.strictEqual(occ[1].start, null);
assert.strictEqual(occ[1].durationMin, null);
assert.strictEqual(occ[2].endDate, '2026-12-23');
assert.strictEqual(occ[2].description, 'Courte note');
assert.strictEqual(occ[3].yuiUnified, true);
assert.strictEqual(occ[3].yuiInstance, 'dev');

// Sans titre → (Sans titre) ; événement sans id ou sans date → ignoré
const odd = googleOccurrences(
    {
        events: [
            { id: 'x', all_day: true, date: '2026-12-01' },
            { title: 'Sans id', all_day: true, date: '2026-12-01' },
            { id: 'nodate', title: 'Sans date' },
        ],
    },
    's',
);
assert.deepStrictEqual(
    odd.map((o) => [o.eventId, o.title]),
    [['x', '(Sans titre)']],
);
assert.deepStrictEqual(googleOccurrences({ events: [] }, 's'), []);

// Charge malformée → lève (la source est gelée, jamais vidée)
assert.throws(() => googleOccurrences({}, 's'));
assert.throws(() => googleOccurrences(null, 's'));
assert.throws(() => googleOccurrences('Error: boom', 's'));
assert.throws(() => googleOccurrences({ events: 'x' }, 's'));

// Liste des agendas : un « Unifié » de N'IMPORTE quelle instance est reconnu
// (marqueur de description posé par create_calendar, ou nom « Unifié »).
{
    const list = parseGoogleCalendars({
        calendars: [
            { id: 'me@g', name: 'me@g', primary: true, access_role: 'owner' },
            {
                id: 'prod-uni@g',
                name: 'Agenda commun',
                access_role: 'owner',
                description:
                    'Agenda unifié écrit par Yui, ne pas modifier à la main (yui:unified)',
            },
            { id: 'old-uni@g', name: ' unifie ', access_role: 'owner' },
            {
                id: 'club@g',
                name: 'Club',
                access_role: 'reader',
                color: '#AABBCC',
            },
            { id: '', name: 'vide' },
        ],
    });
    assert.deepStrictEqual(
        list.map((c) => [c.id, c.unified === true]),
        [
            ['me@g', false],
            ['prod-uni@g', true],
            ['old-uni@g', true],
            ['club@g', false],
        ],
    );
    assert.strictEqual(list[0].primary, true);
    assert.strictEqual(list[3].accessRole, 'reader');
    assert.throws(() => parseGoogleCalendars({ calendars: 'x' }));
}

console.log('calendarSources/google.test OK');
