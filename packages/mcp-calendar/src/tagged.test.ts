import assert from 'assert';
import { CalendarClient, UNIFIED_CALENDAR_DESCRIPTION } from './CalendarClient';
import { taggedCalendars, taggedView, unifiedTaggedView } from './tagged';

const priv = { yuiRule: 'r1', yuiDate: '2026-12-31' };

// timed
assert.deepStrictEqual(
    taggedView(
        {
            id: 'e1',
            summary: 'Rule',
            start: { dateTime: '2026-12-31T14:00:00+01:00' },
            end: { dateTime: '2026-12-31T14:30:00+01:00' },
            extendedProperties: { private: priv },
        },
        'primary',
    ),
    {
        id: 'e1',
        calendarId: 'primary',
        title: 'Rule',
        date: '2026-12-31',
        allDay: false,
        start: '14:00',
        durationMin: 30,
        yuiRule: 'r1',
        yuiDate: '2026-12-31',
        yuiInstance: null,
    },
);

// timed in UTC representation still reads Paris time
const utc = taggedView(
    {
        id: 'e2',
        start: { dateTime: '2026-07-01T12:00:00Z' },
        end: { dateTime: '2026-07-01T13:00:00Z' },
        extendedProperties: { private: priv },
    },
    'c',
);
assert.strictEqual(utc?.start, '14:00');
assert.strictEqual(utc?.date, '2026-07-01');
assert.strictEqual(utc?.durationMin, 60);

// all-day
assert.deepStrictEqual(
    taggedView(
        {
            id: 'e3',
            summary: 'Day',
            start: { date: '2026-12-31' },
            end: { date: '2027-01-01' },
            extendedProperties: { private: priv },
        },
        'primary',
    ),
    {
        id: 'e3',
        calendarId: 'primary',
        title: 'Day',
        date: '2026-12-31',
        allDay: true,
        start: null,
        durationMin: null,
        yuiRule: 'r1',
        yuiDate: '2026-12-31',
        yuiInstance: null,
    },
);

// untagged / cancelled
assert.strictEqual(
    taggedView({ id: 'x', start: { date: '2026-12-31' } }, 'primary'),
    null,
);
assert.strictEqual(
    taggedView(
        {
            id: 'y',
            status: 'cancelled',
            start: { date: '2026-12-31' },
            extendedProperties: { private: priv },
        },
        'primary',
    ),
    null,
);

// Agendas lisibles : l'agenda principal est exposé sous l'alias 'primary'
assert.deepStrictEqual(
    taggedCalendars([
        { id: 'moi@gmail.com', primary: true, accessRole: 'owner' },
        { id: 'pro@group.calendar.google.com', accessRole: 'writer' },
        {
            id: 'fr.french#holiday@group.v.calendar.google.com',
            accessRole: 'reader',
        },
        { accessRole: 'owner' },
    ]),
    {
        primaryId: 'moi@gmail.com',
        calendars: [
            { fetchId: 'moi@gmail.com', reportId: 'primary' },
            {
                fetchId: 'pro@group.calendar.google.com',
                reportId: 'pro@group.calendar.google.com',
            },
        ],
    },
);
assert.deepStrictEqual(taggedCalendars([{ id: 'a', accessRole: 'owner' }]), {
    primaryId: null,
    calendars: [{ fetchId: 'a', reportId: 'a' }],
});

// yuiInstance exposé quand présent
assert.strictEqual(
    taggedView(
        {
            id: 'e4',
            start: { date: '2026-12-31' },
            extendedProperties: { private: { ...priv, yuiInstance: 'prod' } },
        },
        'primary',
    )?.yuiInstance,
    'prod',
);

// listTaggedEvents : agendas masqués compris, `scanned` = agendas parcourus
async function listing(): Promise<void> {
    const client = new CalendarClient({} as never);
    let listArgs: Record<string, unknown> | null = null;
    const fetched: string[] = [];
    (client as unknown as { cal: unknown }).cal = {
        calendarList: {
            list: async (args: Record<string, unknown>) => {
                listArgs = args;
                return {
                    data: {
                        items: [
                            {
                                id: 'moi@gmail.com',
                                primary: true,
                                accessRole: 'owner',
                            },
                            {
                                id: 'cache@group.calendar.google.com',
                                accessRole: 'owner',
                                hidden: true,
                            },
                            {
                                id: 'ro@group.calendar.google.com',
                                accessRole: 'reader',
                            },
                        ],
                    },
                };
            },
        },
        events: {
            list: async (args: { calendarId: string }) => {
                fetched.push(args.calendarId);
                return {
                    data: {
                        items: [
                            {
                                id: `ev-${args.calendarId}`,
                                start: { date: '2026-12-31' },
                                extendedProperties: {
                                    private: { ...priv, yuiInstance: 'me' },
                                },
                            },
                        ],
                    },
                };
            },
        },
    };
    const res = await client.listTaggedEvents('2026-12-01', '2026-12-31');
    assert.strictEqual(listArgs!.showHidden, true);
    assert.deepStrictEqual(fetched.sort(), [
        'cache@group.calendar.google.com',
        'moi@gmail.com',
    ]);
    assert.deepStrictEqual(res.scanned, [
        'primary',
        'cache@group.calendar.google.com',
    ]);
    assert.strictEqual(res.primaryId, 'moi@gmail.com');
    assert.ok(res.events.every((e) => e.yuiInstance === 'me'));
}

// --- unified tags ---
assert.deepStrictEqual(
    unifiedTaggedView(
        {
            id: 'u1',
            summary: 'Réunion',
            location: 'Salle 2',
            description: 'x',
            start: { dateTime: '2026-12-31T14:00:00+01:00' },
            end: { dateTime: '2026-12-31T14:30:00+01:00' },
            extendedProperties: {
                private: {
                    yuiUnified: 'k1',
                    yuiInstance: 'prod',
                    yuiSources: 'outlook,perso',
                },
            },
        },
        'unified@group.calendar.google.com',
    ),
    {
        id: 'u1',
        calendarId: 'unified@group.calendar.google.com',
        title: 'Réunion',
        date: '2026-12-31',
        endDate: null,
        allDay: false,
        start: '14:00',
        durationMin: 30,
        location: 'Salle 2',
        description: 'x',
        yuiUnified: 'k1',
        yuiInstance: 'prod',
        yuiSources: ['outlook', 'perso'],
    },
);
const multi = unifiedTaggedView(
    {
        id: 'u2',
        summary: 'Vacances',
        start: { date: '2026-12-01' },
        end: { date: '2026-12-04' },
        extendedProperties: { private: { yuiUnified: 'k2' } },
    },
    'u',
);
assert.strictEqual(multi?.allDay, true);
assert.strictEqual(multi?.date, '2026-12-01');
assert.strictEqual(multi?.endDate, '2026-12-03');
assert.strictEqual(multi?.start, null);
assert.strictEqual(multi?.durationMin, null);
assert.strictEqual(multi?.location, null);
assert.strictEqual(multi?.description, null);
assert.strictEqual(multi?.yuiInstance, null);
// Posé avant `yuiSources` : sources inconnues (null, jamais []).
assert.strictEqual(multi?.yuiSources, null);
assert.strictEqual(
    unifiedTaggedView(
        {
            id: 'u3',
            start: { date: '2026-12-01' },
            end: { date: '2026-12-02' },
            extendedProperties: { private: { yuiUnified: 'k3' } },
        },
        'u',
    )?.endDate,
    null,
);
assert.strictEqual(
    unifiedTaggedView(
        {
            id: 'u4',
            start: { date: '2026-12-01' },
            extendedProperties: { private: priv },
        },
        'u',
    ),
    null,
);
assert.strictEqual(
    unifiedTaggedView(
        {
            id: 'u5',
            status: 'cancelled',
            start: { date: '2026-12-01' },
            extendedProperties: { private: { yuiUnified: 'k5' } },
        },
        'u',
    ),
    null,
);
assert.strictEqual(
    taggedView(
        {
            id: 'u6',
            start: { date: '2026-12-01' },
            extendedProperties: { private: { yuiUnified: 'k6' } },
        },
        'u',
    ),
    null,
);

async function unifiedListing(): Promise<void> {
    const client = new CalendarClient({} as never);
    const fetched: string[] = [];
    let listed = false;
    (client as unknown as { cal: unknown }).cal = {
        calendarList: {
            list: async () => {
                listed = true;
                return { data: { items: [] } };
            },
        },
        events: {
            list: async (args: { calendarId: string; pageToken?: string }) => {
                fetched.push(args.calendarId);
                if (!args.pageToken)
                    return {
                        data: {
                            items: [
                                {
                                    id: 'a',
                                    start: { date: '2026-12-31' },
                                    extendedProperties: {
                                        private: { yuiUnified: 'ka' },
                                    },
                                },
                                {
                                    id: 'r',
                                    start: { date: '2026-12-31' },
                                    extendedProperties: { private: priv },
                                },
                            ],
                            nextPageToken: 'p2',
                        },
                    };
                return {
                    data: {
                        items: [
                            {
                                id: 'b',
                                start: { date: '2026-12-30' },
                                extendedProperties: {
                                    private: { yuiUnified: 'kb' },
                                },
                            },
                        ],
                    },
                };
            },
        },
    };
    const res = await client.listTaggedEvents('2026-12-01', '2026-12-31', {
        tag: 'yuiUnified',
        calendarId: 'uni',
    });
    assert.strictEqual(listed, false);
    assert.deepStrictEqual(fetched, ['uni', 'uni']);
    assert.deepStrictEqual(
        (res.events as Array<{ id: string }>).map((e) => e.id),
        ['a', 'b'],
    );
    await assert.rejects(() =>
        client.listTaggedEvents('2026-12-01', '2026-12-31', {
            tag: 'yuiUnified',
        }),
    );
}

async function perCalendar(): Promise<void> {
    const client = new CalendarClient({} as never);
    const tokens: Array<string | undefined> = [];
    (client as unknown as { cal: unknown }).cal = {
        calendarList: {
            list: async () => ({
                data: {
                    items: [
                        {
                            id: 'cal1',
                            summary: 'Perso',
                            backgroundColor: '#123456',
                        },
                    ],
                },
            }),
        },
        events: {
            list: async (args: { pageToken?: string }) => {
                tokens.push(args.pageToken);
                if (!args.pageToken)
                    return {
                        data: {
                            items: [
                                {
                                    id: 'e1',
                                    summary: 'Un',
                                    description: '<b>Bonjour</b> toi',
                                    start: {
                                        dateTime: '2026-12-03T14:00:00+01:00',
                                    },
                                    end: {
                                        dateTime: '2026-12-03T15:00:00+01:00',
                                    },
                                    extendedProperties: {
                                        private: {
                                            yuiInstance: 'dev',
                                            yuiUnified: 'kk',
                                        },
                                    },
                                },
                            ],
                            nextPageToken: 't2',
                        },
                    };
                return {
                    data: {
                        items: [
                            {
                                id: 'e2',
                                summary: 'Deux',
                                start: { date: '2026-12-04' },
                                end: { date: '2026-12-05' },
                            },
                        ],
                    },
                };
            },
        },
    };
    const res = await client.listCalendarEvents(
        'cal1',
        '2026-12-01',
        '2026-12-31',
    );
    assert.deepStrictEqual(tokens, [undefined, 't2']);
    const evs = res.events as Array<Record<string, unknown>>;
    assert.strictEqual(evs.length, 2);
    assert.strictEqual(evs[0].calendar, 'Perso');
    assert.strictEqual(evs[0].calendar_id, 'cal1');
    assert.strictEqual(evs[0].description, 'Bonjour toi');
    assert.strictEqual(evs[0].yui_instance, 'dev');
    assert.strictEqual(evs[0].yui_unified, 'kk');
    assert.ok(!('yui_unified' in evs[1]));
    assert.ok(!('yui_instance' in evs[1]));

    const cals = (await client.listCalendars()) as {
        calendars: Array<{ color: string | null }>;
    };
    assert.strictEqual(cals.calendars[0].color, '#123456');

    (client as unknown as { cal: { events: unknown } }).cal.events = {
        list: async () => {
            throw new Error('boom');
        },
    };
    await assert.rejects(() =>
        client.listCalendarEvents('cal1', '2026-12-01', '2026-12-31'),
    );
}

async function scheduleDropsUnified(): Promise<void> {
    const client = new CalendarClient({} as never);
    (client as unknown as { cal: unknown }).cal = {
        calendarList: {
            list: async () => ({
                data: {
                    items: [{ id: 'c', summary: 'C', accessRole: 'owner' }],
                },
            }),
        },
        events: {
            list: async () => ({
                data: {
                    items: [
                        {
                            id: 'keep',
                            summary: 'Garde',
                            start: { date: '2026-12-03' },
                        },
                        {
                            id: 'drop',
                            summary: 'Unifié',
                            start: { date: '2026-12-03' },
                            extendedProperties: {
                                private: { yuiUnified: 'k' },
                            },
                        },
                    ],
                },
            }),
        },
    };
    const res = (await client.getSchedule({
        startDate: '2026-12-03',
    })) as { days: Array<{ events: Array<{ id: string }> }> };
    assert.deepStrictEqual(
        res.days.flatMap((d) => d.events.map((e) => e.id)),
        ['keep'],
    );
}

async function searchDropsUnified(): Promise<void> {
    const client = new CalendarClient({} as never);
    (client as unknown as { cal: unknown }).cal = {
        calendarList: {
            list: async () => ({
                data: {
                    items: [
                        { id: 'c', summary: 'C', accessRole: 'owner' },
                        { id: 'u', summary: 'Unifié', accessRole: 'owner' },
                    ],
                },
            }),
        },
        events: {
            list: async (args: { calendarId: string }) => ({
                data: {
                    items:
                        args.calendarId === 'c'
                            ? [
                                  {
                                      id: 'keep',
                                      summary: 'Dentiste',
                                      start: { date: '2026-12-03' },
                                  },
                              ]
                            : [
                                  {
                                      id: 'drop',
                                      summary: 'Dentiste',
                                      start: { date: '2026-12-03' },
                                      extendedProperties: {
                                          private: { yuiUnified: 'k' },
                                      },
                                  },
                              ],
                },
            }),
        },
    };
    const res = (await client.searchEvents({ query: 'Dentiste' })) as {
        count: number;
        events: Array<{ id: string }>;
    };
    assert.deepStrictEqual(
        res.events.map((e) => e.id),
        ['keep'],
    );
    assert.strictEqual(res.count, 1);
}

async function createCal(): Promise<void> {
    const client = new CalendarClient({} as never);
    let body: unknown = null;
    (client as unknown as { cal: unknown }).cal = {
        calendars: {
            insert: async (args: { requestBody: unknown }) => {
                body = args.requestBody;
                return { data: { id: 'new@group', summary: 'Unifié' } };
            },
        },
    };
    const res = await client.createCalendar('Unifié');
    assert.deepStrictEqual(res, { id: 'new@group', name: 'Unifié' });
    assert.deepStrictEqual(body, {
        summary: 'Unifié',
        timeZone: 'Europe/Paris',
        // Marqueur : toute instance reconnaît un « Unifié », même d'une autre.
        description: UNIFIED_CALENDAR_DESCRIPTION,
    });
    assert.ok(/\byui:unified\b/.test(UNIFIED_CALENDAR_DESCRIPTION));
}

listing()
    .then(unifiedListing)
    .then(perCalendar)
    .then(scheduleDropsUnified)
    .then(searchDropsUnified)
    .then(createCal)
    .then(() => console.log('tagged.test OK'))
    .catch((e) => {
        console.error(e);
        process.exit(1);
    });
