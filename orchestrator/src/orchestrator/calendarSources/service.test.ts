// Service des sources : cache restauré au démarrage (ids stables), lecture en
// échec = instantané gelé, garde du flux vide, URL jamais dans le cache.
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-calendar-service-'));
process.env.YUI_DATA_DIR = tmp;

/* eslint-disable @typescript-eslint/no-var-requires */
const { CalendarSourcesService } = require('./service');
const { readCache, sourceFingerprint } = require('./cache');
/* eslint-enable @typescript-eslint/no-var-requires */

const SECRET_URL = 'https://ics.example/owa/secret-token-42/calendar.ics';
const UNIFIED = 'unified@group';

fs.mkdirSync(path.join(tmp, 'config'), { recursive: true });
const cfgFile = path.join(tmp, 'config', 'calendar-sources.json');
fs.writeFileSync(
    cfgFile,
    JSON.stringify({
        sources: [
            {
                id: 'perso',
                name: 'Perso',
                color: '#112233',
                role: 'perso',
                kind: 'google',
                calendarId: 'primary',
                enabled: true,
                copyToUnified: true,
            },
            {
                id: 'pro',
                name: 'Outlook pro',
                color: '#445566',
                role: 'pro',
                kind: 'ics',
                url: SECRET_URL,
                enabled: true,
                copyToUnified: true,
            },
        ],
        renames: [],
        unmerge: [],
        unified: { enabled: false, calendarId: UNIFIED },
        knownGoogle: ['me@gmail.com', UNIFIED],
    }),
);

function ics(...events: Array<{ uid: string; title: string; at: string }>) {
    return [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Test//FR',
        ...events.flatMap((e) => [
            'BEGIN:VEVENT',
            'DTSTAMP:20261101T000000Z',
            `UID:${e.uid}`,
            `SUMMARY:${e.title}`,
            `DTSTART;TZID=Europe/Paris:${e.at}`,
            'DURATION:PT1H',
            'END:VEVENT',
        ]),
        'END:VCALENDAR',
        '',
    ].join('\r\n');
}

// ── Faux monde ────────────────────────────────────────────────────────────────
let now = new Date(2026, 11, 1, 9, 0); // 01/12/2026 09:00 local
let icsStatus = 200;
let icsBody = ics({ uid: 'u1', title: 'Revue sprint', at: '20261203T140000' });
let googleFail = false;
let googleEvents: unknown[] = [
    {
        id: 'gev1',
        title: 'Dentiste',
        date: '2026-12-02',
        start: '10:00',
        duration_min: 30,
        all_day: false,
    },
];
const eventCalls: Array<Record<string, unknown>> = [];
let calendarsCalls = 0;

const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    if (name === 'list_calendars') {
        calendarsCalls++;
        return {
            calendars: [
                {
                    id: 'me@gmail.com',
                    name: 'me@gmail.com',
                    primary: true,
                    access_role: 'owner',
                    color: '#112233',
                },
                {
                    id: UNIFIED,
                    name: 'Unifié',
                    primary: false,
                    access_role: 'owner',
                    color: null,
                },
            ],
        };
    }
    if (name === 'list_calendar_events') {
        eventCalls.push(args);
        if (googleFail) throw new Error('Google en panne');
        return { events: googleEvents };
    }
    throw new Error(`outil inattendu : ${name}`);
};

const fetchCalls: string[] = [];
const fakeFetch = (async (url: unknown) => {
    fetchCalls.push(String(url));
    return new Response(icsBody, {
        status: icsStatus,
        headers: { etag: '"v1"' },
    });
}) as unknown as typeof fetch;

function make() {
    return new CalendarSourcesService({
        callTool,
        now: () => now,
        fetch: fakeFetch,
        instanceId: () => 'prod',
    });
}

const titles = (svc: any) =>
    svc
        .agendaEvents('2026-12-01', '2027-03-01')
        .map((e: any) => e.title)
        .sort();

(async () => {
    // ── 0. Sans cache : une première lecture en échec ne rend pas « prêt » ────
    {
        assert.strictEqual(readCache(), null);
        googleFail = true;
        const svc0 = make();
        svc0.start();
        await svc0.idle();
        assert.strictEqual(svc0.ready(), false, 'Google en échec : pas prêt');
        googleFail = false;
        await svc0.refresh('perso');
        assert.strictEqual(svc0.ready(), true, 'lecture réussie : prêt');
        svc0.stop();
        fs.rmSync(path.join(tmp, 'state', 'calendar-sources-cache.json'));
        eventCalls.length = 0;
        fetchCalls.length = 0;
        calendarsCalls = 0;
    }

    // ── 1. Pas de cache : pas prêt avant la première lecture complète ──────────
    assert.strictEqual(readCache(), null);
    const svc = make();
    svc.start();
    assert.strictEqual(svc.ready(), false);
    await svc.idle();
    assert.strictEqual(svc.ready(), true);
    assert.deepStrictEqual(titles(svc), ['Dentiste', 'Revue sprint']);
    const ids1 = svc
        .agendaEvents('2026-12-01', '2027-03-01')
        .map((e: any) => e.id)
        .sort();
    assert.deepStrictEqual(ids1, ['gev1', 'ics:pro:u1']);
    const ev = svc
        .agendaEvents('2026-12-01', '2027-03-01')
        .find((e: any) => e.id === 'gev1');
    assert.strictEqual(ev.calendar, 'Perso');
    assert.strictEqual(ev.calendarId, 'perso');
    assert.deepStrictEqual(ev.sources, ['Perso']);
    assert.strictEqual(ev.role, 'perso');
    // l'agenda Unifié n'est jamais lu
    assert.ok(eventCalls.length >= 1);
    assert.ok(eventCalls.every((a) => a.calendarId !== UNIFIED));
    assert.strictEqual(eventCalls[0].calendarId, 'primary');
    assert.strictEqual(eventCalls[0].startDate, '2026-12-01');
    assert.strictEqual(eventCalls[0].endDate, '2027-03-03');
    assert.strictEqual(svc.statusOf('pro').count, 1);
    assert.strictEqual(svc.statusOf('pro').error, null);
    assert.strictEqual(svc.statusOf('pro').stale, false);
    assert.deepStrictEqual(svc.pendingSources(), []);
    assert.deepStrictEqual(svc.frozenSources(), []);

    // cache : jamais l'URL
    const cacheText = fs.readFileSync(
        path.join(tmp, 'state', 'calendar-sources-cache.json'),
        'utf8',
    );
    assert.ok(!cacheText.includes('secret-token-42'));
    assert.ok(!cacheText.includes('ics.example'));
    assert.strictEqual(
        readCache().pro.fingerprint,
        sourceFingerprint({ kind: 'ics', url: SECRET_URL }),
    );
    svc.stop();

    // ── 2. Redémarrage : prêt depuis le cache, mêmes ids ───────────────────────
    const svc2 = make();
    let changes = 0;
    svc2.onChange(() => changes++);
    svc2.start();
    assert.strictEqual(svc2.ready(), true, 'prêt dès le démarrage (cache)');
    assert.deepStrictEqual(
        svc2
            .agendaEvents('2026-12-01', '2027-03-01')
            .map((e: any) => e.id)
            .sort(),
        ids1,
    );
    await svc2.idle();
    assert.strictEqual(changes, 0, 'relecture identique : pas de onChange');

    // ── 3. onChange une fois pour une lecture qui change ───────────────────────
    icsBody = ics({
        uid: 'u1',
        title: 'Revue sprint v2',
        at: '20261203T140000',
    });
    await svc2.refresh('pro');
    assert.strictEqual(changes, 1);
    await svc2.refresh('pro');
    assert.strictEqual(changes, 1, 'identique : pas de second onChange');
    assert.strictEqual(await svc2.refresh('inconnue'), null);

    // ── 4. Lien ICS en 404 : événements gelés, erreur sans URL ────────────────
    icsStatus = 404;
    const st = await svc2.refresh('pro');
    assert.strictEqual(st.error, 'HTTP 404');
    assert.strictEqual(st.count, 1);
    // Source en échec : gelée pour « Unifié » (ses événements y restent),
    // mais pas « en attente » (elle a déjà été lue).
    assert.deepStrictEqual(svc2.frozenSources(), ['pro']);
    assert.deepStrictEqual(svc2.pendingSources(), []);
    assert.ok(titles(svc2).includes('Revue sprint v2'));
    assert.strictEqual(changes, 1);

    // Une lecture ratée n'est pas une panne ; une heure sans lecture, si.
    const HOUR = 3_600_000;
    assert.deepStrictEqual(svc2.lateSources(HOUR), []);
    now = new Date(2026, 11, 1, 10, 1);
    await svc2.refresh('perso');
    await svc2.refresh('pro');
    assert.deepStrictEqual(svc2.lateSources(HOUR), ['pro']);
    const role = (r: string) =>
        svc2.mutate((cfg: any) => {
            cfg.sources.find((s: any) => s.id === 'pro').role = r;
        });
    role('ignore');
    assert.deepStrictEqual(svc2.lateSources(HOUR), []);
    role('pro');
    await svc2.idle();
    now = new Date(2026, 11, 1, 9, 0);

    // ── 5. Plus de 7 jours sans lecture réussie : stale ────────────────────────
    now = new Date(2026, 11, 9, 9, 30);
    await svc2.refresh('pro');
    assert.strictEqual(svc2.statusOf('pro').stale, true);
    assert.strictEqual(svc2.statusOf('pro').count, 1);
    now = new Date(2026, 11, 1, 9, 0);
    icsStatus = 200;

    // ── 6. Flux vide : gardé, accepté seulement 15 min après le premier ──────────────────────
    icsBody = ics();
    await svc2.refresh('pro');
    assert.ok(titles(svc2).includes('Revue sprint v2'), '1er vide : gardé');
    assert.strictEqual(svc2.statusOf('pro').count, 1);
    assert.strictEqual(
        svc2.statusOf('pro').error,
        'flux vide, instantané gardé',
    );
    await svc2.refresh('pro');
    assert.ok(
        titles(svc2).includes('Revue sprint v2'),
        '2e vide trop tôt (même minute) : toujours gardé',
    );
    assert.strictEqual(svc2.statusOf('pro').count, 1);
    now = new Date(2026, 11, 1, 9, 14);
    await svc2.refresh('pro');
    assert.ok(titles(svc2).includes('Revue sprint v2'), '< 15 min : gardé');
    now = new Date(2026, 11, 1, 9, 15);
    await svc2.refresh('pro');
    assert.ok(
        !titles(svc2).includes('Revue sprint v2'),
        'vide 15 min plus tard : accepté',
    );
    assert.strictEqual(svc2.statusOf('pro').count, 0);
    assert.strictEqual(svc2.statusOf('pro').error, null);
    icsBody = ics({ uid: 'u1', title: 'Revue sprint', at: '20261203T140000' });
    await svc2.refresh('pro');
    now = new Date(2026, 11, 1, 9, 0);

    // ── 7. Source Google en panne : instantané gardé ──────────────────────────
    googleFail = true;
    const gs = await svc2.refresh('perso');
    assert.strictEqual(gs.error, 'Google en panne');
    assert.ok(titles(svc2).includes('Dentiste'));
    assert.ok(svc2.frozenSources().includes('perso'));
    googleFail = false;
    // Relue avec succès : dégelée.
    await svc2.refresh('perso');
    assert.ok(!svc2.frozenSources().includes('perso'));

    // ── 8. Fenêtre passée à la volée : Google pour la fenêtre, ICS en mémoire ─
    const before = eventCalls.length;
    googleEvents = [
        {
            id: 'old',
            title: 'Vieux rdv',
            date: '2026-11-02',
            start: '09:00',
            duration_min: 60,
            all_day: false,
        },
    ];
    icsBody = ics(
        { uid: 'u0', title: 'Passé ICS', at: '20261103T090000' },
        { uid: 'u1', title: 'Revue sprint', at: '20261203T140000' },
    );
    await svc2.refresh('pro');
    const win = await svc2.windowEvents('2026-11-01', '2026-11-05');
    assert.deepStrictEqual(win.map((u: any) => u.title).sort(), [
        'Passé ICS',
        'Vieux rdv',
    ]);
    const winCall = eventCalls[eventCalls.length - 1];
    assert.strictEqual(winCall.startDate, '2026-11-01');
    assert.strictEqual(winCall.endDate, '2026-11-05');
    assert.ok(eventCalls.length > before);
    // la fenêtre n'a rien changé au cache ni à la vue
    assert.ok(!titles(svc2).includes('Vieux rdv'));
    assert.ok(
        !JSON.stringify(readCache()).includes('Vieux rdv'),
        'fenêtre non cachée',
    );
    googleEvents = [
        {
            id: 'gev1',
            title: 'Dentiste',
            date: '2026-12-02',
            start: '10:00',
            duration_min: 30,
            all_day: false,
        },
    ];

    // ── 8b. Fenêtre à cheval sur aujourd'hui : passé lu, reste en mémoire ────
    googleEvents = [
        {
            id: 'yday',
            title: 'Hier',
            date: '2026-11-30',
            start: '09:00',
            duration_min: 60,
            all_day: false,
        },
    ];
    {
        const before8 = eventCalls.length;
        const w = await svc2.agendaWindow('2026-11-30', '2026-12-06');
        assert.strictEqual(w.partial, false);
        assert.deepStrictEqual(w.events.map((u: any) => u.title).sort(), [
            'Dentiste',
            'Hier',
            'Revue sprint',
        ]);
        assert.strictEqual(eventCalls.length, before8 + 1, 'un seul appel');
        const c = eventCalls[eventCalls.length - 1];
        assert.strictEqual(c.startDate, '2026-11-30');
        assert.strictEqual(c.endDate, '2026-11-30', 'passé seulement');
        // Va-et-vient : la partie passée vient du mémo, pas de Google.
        await svc2.agendaWindow('2026-11-30', '2026-12-06');
        assert.strictEqual(eventCalls.length, before8 + 1, 'mémo de fenêtre');
        // Fenêtre future : aucune lecture.
        const fut = await svc2.agendaWindow('2026-12-01', '2026-12-07');
        assert.strictEqual(fut.partial, false);
        assert.strictEqual(eventCalls.length, before8 + 1);
        // Lecture du passé en échec : repli signalé (partial), le reste vit.
        googleFail = true;
        const ko = await svc2.agendaWindow('2026-11-29', '2026-12-06');
        googleFail = false;
        assert.strictEqual(ko.partial, true, 'repli signalé');
        assert.ok(ko.events.some((u: any) => u.title === 'Dentiste'));
        assert.ok(!ko.events.some((u: any) => u.title === 'Hier'));
        // L'échec n'est pas mémorisé : la relecture suivante réessaie.
        const ok = await svc2.agendaWindow('2026-11-29', '2026-12-06');
        assert.strictEqual(ok.partial, false);
        assert.ok(ok.events.some((u: any) => u.title === 'Hier'));
    }
    googleEvents = [
        {
            id: 'gev1',
            title: 'Dentiste',
            date: '2026-12-02',
            start: '10:00',
            duration_min: 30,
            all_day: false,
        },
    ];

    // ── 9. Changer l'URL via mutate : instantané jeté, source en attente ──────
    const gen = svc2.generation();
    assert.ok(gen.startsWith('unified:'));
    const fp = readCache().pro.fingerprint;
    const fetchesBefore = fetchCalls.length;
    svc2.mutate((cfg: any) => {
        cfg.sources.find((s: any) => s.id === 'pro').url =
            'https://ics.example/owa/other-token/calendar.ics';
    });
    assert.strictEqual(svc2.statusOf('pro').count, 0);
    assert.strictEqual(svc2.statusOf('pro').lastOkAt, null);
    assert.deepStrictEqual(svc2.pendingSources(), ['pro']);
    assert.deepStrictEqual(svc2.frozenSources(), ['pro']);
    assert.ok(!titles(svc2).includes('Revue sprint'));
    const genPending = svc2.generation();
    assert.notStrictEqual(
        genPending,
        gen,
        'instantané jeté : génération changée',
    );
    await svc2.idle();
    assert.notStrictEqual(
        svc2.generation(),
        genPending,
        'relue : de nouveau changée',
    );
    assert.ok(
        fetchCalls.length > fetchesBefore,
        'source changée relue tout de suite',
    );
    assert.notStrictEqual(readCache().pro.fingerprint, fp);
    assert.ok(titles(svc2).includes('Revue sprint'));
    assert.ok(
        !fs
            .readFileSync(
                path.join(tmp, 'state', 'calendar-sources-cache.json'),
                'utf8',
            )
            .includes('other-token'),
    );

    // ── 10. Retirer une source change la génération ───────────────────────────
    svc2.mutate((cfg: any) => {
        cfg.sources = cfg.sources.filter((s: any) => s.id !== 'pro');
    });
    assert.notStrictEqual(svc2.generation(), gen);
    assert.deepStrictEqual(titles(svc2), ['Dentiste']);
    await svc2.idle();
    svc2.stop();
    assert.ok(calendarsCalls >= 1);

    console.log('service.test.ts OK');
})().catch((e) => {
    console.error(e);
    process.exit(1);
});
