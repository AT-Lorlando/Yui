// Routes des sources d'agenda : URL ICS masquée (et gardée sur un PUT qui
// renvoie la forme masquée), renommages avec aperçu, « ne pas fusionner »,
// création de « Unifié » refusée tant que l'écriture est désactivée, et
// /calendar/agenda servi depuis la vue unifiée (fenêtre from/to, membres).
import assert from 'assert';
import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-calsources-routes-'));
process.env.YUI_DATA_DIR = tmp;

/* eslint-disable @typescript-eslint/no-var-requires */
const { calendarSourcesRoutes } = require('./calendarSources');
const { calendarRoutes } = require('./calendar');
const {
    CalendarSourcesService,
    setCalendarSourcesService,
} = require('../../orchestrator/calendarSources/service');
const { addDays, localYmd } = require('../../orchestrator/schedule/dayPlan');
/* eslint-enable @typescript-eslint/no-var-requires */

const today: string = localYmd(new Date());
const SECRET = 'secret-token-42';
const URL_A = `https://ics.example/owa/${SECRET}/calendar.ics`;
const URL_B = 'https://other.example/cal/abc-xyz-999/basic.ics';
const URL_C = 'https://third.example/feed/zzz-777/c.ics';
const UNIFIED = 'unified@group';

const cfgFile = path.join(tmp, 'config', 'calendar-sources.json');
fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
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
        ],
        renames: [],
        unmerge: [],
        unified: { enabled: false, calendarId: UNIFIED },
        knownGoogle: ['me@gmail.com', 'fam@group', UNIFIED],
    }),
);
const readCfg = () => JSON.parse(fs.readFileSync(cfgFile, 'utf8'));

const ymdIcs = (d: string) => d.replace(/-/g, '');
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
const slotDay = addDays(today, 2);
const bodies: Record<string, string> = {
    [URL_A]: ics(
        { uid: 'a1', title: 'Événement pro', at: `${ymdIcs(slotDay)}T120000` },
        {
            uid: 'a2',
            title: 'Événement pro',
            at: `${ymdIcs(addDays(today, 3))}T090000`,
        },
    ),
    [URL_B]: ics({
        uid: 'b1',
        title: 'Point Airbus',
        at: `${ymdIcs(slotDay)}T120000`,
    }),
    [URL_C]: ics({
        uid: 'c1',
        title: 'Autre',
        at: `${ymdIcs(addDays(today, 4))}T080000`,
    }),
};
const fetchCalls: string[] = [];
const fakeFetch = (async (url: unknown) => {
    fetchCalls.push(String(url));
    const body = bodies[String(url)];
    return new Response(body ?? 'nope', { status: body ? 200 : 404 });
}) as unknown as typeof fetch;

const calendars = [
    { id: 'me@gmail.com', name: 'me@gmail.com', primary: true },
    { id: 'fam@group', name: 'Famille', primary: false },
    { id: UNIFIED, name: 'Unifié', primary: false },
    // « Unifié » de l'autre instance (même compte Google), id inconnu ici.
    {
        id: 'prod-uni@group',
        name: 'Commun',
        primary: false,
        description: 'Agenda unifié écrit par Yui (yui:unified)',
    },
];
const svcCalls: string[] = [];
const eventArgs: Array<Record<string, unknown>> = [];
let pastFail = false;
const svcCallTool = async (name: string, args: Record<string, unknown>) => {
    svcCalls.push(name);
    if (name === 'list_calendars') return { calendars };
    if (name === 'list_calendar_events') {
        assert.notStrictEqual(args.calendarId, UNIFIED);
        eventArgs.push(args);
        if (pastFail && String(args.startDate) < today)
            throw new Error('Google en panne');
        if (args.calendarId === 'primary')
            return {
                events: [
                    {
                        id: 'perso-allday',
                        title: 'Anniversaire',
                        date: addDays(today, 1),
                        all_day: true,
                    },
                ],
            };
        return { events: [] };
    }
    throw new Error(`outil inattendu : ${name}`);
};
const svc = new CalendarSourcesService({
    callTool: svcCallTool,
    fetch: fakeFetch,
    instanceId: () => 'dev',
});
setCalendarSourcesService(svc);

const toolCalls: Array<{ name: string; args: any }> = [];
const toolsHandler = {
    callWithStatus: async (name: string, args: any) => {
        toolCalls.push({ name, args });
        if (name === 'create_calendar')
            return {
                result: JSON.stringify({ id: 'new-unified@group', name }),
                isError: false,
            };
        if (name === 'get_schedule')
            return {
                result: JSON.stringify({ days: [], events: [] }),
                isError: false,
            };
        return { result: `outil inattendu : ${name}`, isError: true };
    },
};

const requireAuth = (req: any, res: any, next: any) =>
    req.headers.authorization === 'Bearer t'
        ? next()
        : res.status(401).json({ error: 'unauthorized' });

async function serve() {
    const app = express();
    app.use(express.json());
    app.use('/', calendarSourcesRoutes(requireAuth, toolsHandler));
    app.use('/', calendarRoutes(requireAuth, toolsHandler));
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as any).port;
    const call = async (
        method: string,
        p: string,
        body?: unknown,
        auth = true,
    ) => {
        const res = await fetch(`http://127.0.0.1:${port}${p}`, {
            method,
            headers: {
                'Content-Type': 'application/json',
                ...(auth ? { Authorization: 'Bearer t' } : {}),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        assert.ok(!text.includes(SECRET), `${method} ${p} : URL en clair`);
        assert.ok(!text.includes('abc-xyz-999'), `${method} ${p} : URL B`);
        return {
            status: res.status,
            body: text ? JSON.parse(text) : null,
        };
    };
    return { server, call };
}

async function run(): Promise<void> {
    const { server, call } = await serve();
    try {
        // ── Auth par route ───────────────────────────────────────────────────
        for (const [m, p] of [
            ['GET', '/calendar/sources'],
            ['POST', '/calendar/sources'],
            ['GET', '/calendar/sources/google'],
            ['GET', '/calendar/renames'],
            ['POST', '/calendar/unmerge'],
            ['POST', '/calendar/unified/create'],
            ['GET', '/calendar/unified/status'],
        ])
            assert.strictEqual(
                (await call(m, p, m === 'GET' ? undefined : {}, false)).status,
                401,
                p,
            );

        // ── Liste initiale ────────────────────────────────────────────────────
        const l0 = await call('GET', '/calendar/sources');
        assert.strictEqual(l0.status, 200);
        assert.deepStrictEqual(
            l0.body.sources.map((s: any) => s.id),
            ['perso'],
        );
        assert.deepStrictEqual(l0.body.unified, {
            enabled: false,
            calendarId: UNIFIED,
        });
        assert.strictEqual(l0.body.sources[0].isNew, false);
        assert.ok('status' in l0.body.sources[0]);

        // ── Source ICS : 201, URL masquée ────────────────────────────────────
        const bad = await call('POST', '/calendar/sources', {
            kind: 'ics',
            name: 'X',
            url: 'ftp://nope',
        });
        assert.strictEqual(bad.status, 400);
        assert.strictEqual(typeof bad.body.error, 'string');

        const c = await call('POST', '/calendar/sources', {
            kind: 'ics',
            name: 'Outlook pro',
            role: 'pro',
            url: URL_A,
        });
        assert.strictEqual(c.status, 201, JSON.stringify(c.body));
        const idA = c.body.source.id;
        assert.strictEqual(c.body.source.url, 'https://ics.example/…');
        assert.strictEqual(readCfg().sources[1].url, URL_A);
        await svc.idle();
        assert.ok(fetchCalls.includes(URL_A), 'lu en arrière-plan');
        const g = await call('GET', '/calendar/sources');
        const sA = g.body.sources.find((s: any) => s.id === idA);
        assert.strictEqual(sA.url, 'https://ics.example/…');
        assert.strictEqual(sA.status.count, 2);
        assert.strictEqual(sA.status.error, null);

        // ── PUT avec l'URL masquée : URL réelle gardée ──────────────────────
        const p1 = await call('PUT', `/calendar/sources/${idA}`, {
            ...sA,
            name: 'Outlook boulot',
        });
        assert.strictEqual(p1.status, 200, JSON.stringify(p1.body));
        assert.strictEqual(p1.body.source.name, 'Outlook boulot');
        assert.strictEqual(
            readCfg().sources.find((s: any) => s.id === idA).url,
            URL_A,
        );
        assert.strictEqual(p1.body.source.status.count, 2, 'instantané gardé');
        assert.strictEqual(
            (await call('PUT', '/calendar/sources/nope', {})).status,
            404,
        );

        // ── Source B + fusion « Événement pro » / « Point Airbus » ──────────
        const cb = await call('POST', '/calendar/sources', {
            kind: 'ics',
            name: 'Gmail pro',
            role: 'pro',
            url: URL_B,
        });
        assert.strictEqual(cb.status, 201);
        const idB = cb.body.source.id;
        await svc.idle();
        await svc.refresh('perso'); // service non démarré : lecture à la main
        assert.strictEqual(svc.ready(), true);

        const ag = await call(
            'GET',
            `/calendar/agenda?from=${today}&to=${addDays(today, 4)}`,
        );
        assert.strictEqual(ag.status, 200, JSON.stringify(ag.body));
        assert.strictEqual(ag.body.days.length, 5);
        const merged = ag.body.days[2].events;
        assert.strictEqual(merged.length, 1);
        const m = merged[0];
        assert.strictEqual(m.title, 'Point Airbus');
        assert.strictEqual(m.start, '12:00');
        assert.strictEqual(m.end, '13:00');
        assert.strictEqual(m.durationMin, 60);
        const allDay = ag.body.days[1].events.find(
            (x: any) => x.title === 'Anniversaire',
        );
        assert.ok(allDay, 'journée entière perso');
        assert.strictEqual(allDay.allDay, true);
        assert.strictEqual(allDay.durationMin, null);
        assert.strictEqual(m.calendar, 'Gmail pro');
        assert.strictEqual(m.calendarId, idB);
        assert.strictEqual(m.color, cb.body.source.color);
        assert.strictEqual(m.role, 'pro');
        assert.deepStrictEqual(
            [...m.sources].sort(),
            ['Gmail pro', 'Outlook boulot'].sort(),
        );
        assert.deepStrictEqual([...m.sourceIds].sort(), [idA, idB].sort());
        assert.strictEqual(m.members.length, 2);
        for (const x of m.members) {
            assert.strictEqual(typeof x.key, 'string');
            assert.strictEqual(x.date, slotDay);
            assert.ok(['Outlook boulot', 'Gmail pro'].includes(x.source));
        }
        const single = ag.body.days[3].events[0];
        assert.strictEqual(single.title, 'Événement pro');
        assert.deepStrictEqual(single.members, []);
        assert.deepStrictEqual(single.sources, ['Outlook boulot']);
        assert.ok(
            !toolCalls.some((t) => t.name === 'get_schedule'),
            'vue unifiée : pas de get_schedule',
        );

        // ── Ne pas fusionner ─────────────────────────────────────────────────
        assert.strictEqual(
            (
                await call('POST', '/calendar/unmerge', {
                    a: 'x',
                    b: 'x',
                    date: slotDay,
                })
            ).status,
            400,
        );
        const um = await call('POST', '/calendar/unmerge', {
            a: m.members[0].key,
            b: m.members[1].key,
            date: slotDay,
        });
        assert.strictEqual(um.status, 201, JSON.stringify(um.body));
        const split = await call(
            'GET',
            `/calendar/agenda?from=${slotDay}&to=${slotDay}`,
        );
        assert.strictEqual(split.body.days[0].events.length, 2);
        assert.strictEqual(
            (await call('DELETE', `/calendar/unmerge/${um.body.pair.id}`))
                .status,
            200,
        );
        assert.strictEqual(
            (await call('DELETE', `/calendar/unmerge/${um.body.pair.id}`))
                .status,
            404,
        );
        const again = await call(
            'GET',
            `/calendar/agenda?from=${slotDay}&to=${slotDay}`,
        );
        assert.strictEqual(again.body.days[0].events.length, 1);

        // ── Fenêtre passée : lue à la volée ──────────────────────────────────
        const nPast = eventArgs.length;
        const past = await call(
            'GET',
            '/calendar/agenda?from=2026-11-01&to=2026-11-03',
        );
        assert.strictEqual(past.status, 200);
        assert.strictEqual(past.body.days.length, 3);
        assert.strictEqual(past.body.days[0].date, '2026-11-01');
        assert.ok(eventArgs.length > nPast, 'passé lu à la volée');
        const nToday = eventArgs.length;
        await call('GET', `/calendar/agenda?from=${today}&to=${today}`);
        assert.strictEqual(
            eventArgs.length,
            nToday,
            'fenêtre de l horizon : en mémoire',
        );

        // ── Semaine à cheval : seul le passé est lu, le reste en mémoire ─────
        const wFrom = addDays(today, -2);
        const wTo = addDays(today, 4);
        const nWeek = eventArgs.length;
        const week = await call(
            'GET',
            `/calendar/agenda?from=${wFrom}&to=${wTo}`,
        );
        assert.strictEqual(week.status, 200);
        assert.strictEqual(week.body.calendarOk, true);
        const read = eventArgs.slice(nWeek);
        assert.ok(read.length > 0);
        for (const a of read) {
            assert.strictEqual(a.startDate, wFrom);
            assert.strictEqual(a.endDate, addDays(today, -1), 'passé seul');
        }
        const tomorrow = week.body.days.find(
            (d: any) => d.date === addDays(today, 1),
        );
        assert.ok(
            tomorrow.events.some((e: any) => e.title === 'Anniversaire'),
            'à venir depuis la vue',
        );
        // Lecture du passé en échec : calendarOk false (ligne ambre de l'app).
        pastFail = true;
        const degraded = await call(
            'GET',
            `/calendar/agenda?from=${addDays(today, -3)}&to=${wTo}`,
        );
        pastFail = false;
        assert.strictEqual(degraded.status, 200);
        assert.strictEqual(degraded.body.calendarOk, false);
        assert.ok(
            degraded.body.days
                .find((d: any) => d.date === addDays(today, 1))
                .events.some((e: any) => e.title === 'Anniversaire'),
        );

        // ── Validation from/to ───────────────────────────────────────────────
        assert.strictEqual(
            (
                await call(
                    'GET',
                    '/calendar/agenda?from=2026-11-03&to=2026-11-01',
                )
            ).status,
            400,
        );
        assert.strictEqual(
            (
                await call(
                    'GET',
                    `/calendar/agenda?from=2026-11-01&to=${addDays(
                        '2026-11-01',
                        62,
                    )}`,
                )
            ).status,
            400,
        );
        assert.strictEqual(
            (
                await call(
                    'GET',
                    `/calendar/agenda?from=2026-11-01&to=${addDays(
                        '2026-11-01',
                        61,
                    )}`,
                )
            ).status,
            200,
        );
        assert.strictEqual(
            (
                await call(
                    'GET',
                    '/calendar/agenda?from=2026-13-01&to=2026-13-02',
                )
            ).status,
            400,
        );

        // ── Renommages ───────────────────────────────────────────────────────
        const rule = {
            sourceId: idA,
            match: { title: { equals: 'Événement pro' } },
            title: 'Point équipe',
        };
        const before = fs.readFileSync(cfgFile, 'utf8');
        const pv = await call('POST', '/calendar/renames/preview', rule);
        assert.strictEqual(pv.status, 200, JSON.stringify(pv.body));
        assert.strictEqual(pv.body.events.length, 2);
        assert.deepStrictEqual(pv.body.events[0], {
            date: slotDay,
            start: '12:00',
            from: 'Événement pro',
            to: 'Point équipe',
        });
        assert.strictEqual(fs.readFileSync(cfgFile, 'utf8'), before);
        assert.strictEqual(
            (await call('POST', '/calendar/renames/preview', { sourceId: 'x' }))
                .status,
            400,
        );
        const rc = await call('POST', '/calendar/renames', rule);
        assert.strictEqual(rc.status, 201);
        const rid = rc.body.rename.id;
        assert.strictEqual(
            (await call('GET', '/calendar/renames')).body.renames.length,
            1,
        );
        const afterRename = await call(
            'GET',
            `/calendar/agenda?from=${addDays(today, 3)}&to=${addDays(
                today,
                3,
            )}`,
        );
        assert.strictEqual(
            afterRename.body.days[0].events[0].title,
            'Point équipe',
        );
        const rp = await call('PUT', `/calendar/renames/${rid}`, {
            ...rule,
            title: 'Point hebdo',
        });
        assert.strictEqual(rp.status, 200);
        assert.strictEqual(rp.body.rename.title, 'Point hebdo');
        assert.strictEqual(rp.body.rename.id, rid);
        assert.strictEqual(
            (await call('PUT', '/calendar/renames/nope', rule)).status,
            404,
        );
        assert.strictEqual(
            (await call('DELETE', `/calendar/renames/${rid}`)).status,
            200,
        );
        assert.strictEqual(
            (await call('DELETE', `/calendar/renames/${rid}`)).status,
            404,
        );
        const r2 = await call('POST', '/calendar/renames', rule);
        assert.strictEqual(r2.status, 201);

        // ── PUT avec une nouvelle URL : remplacée, instantané jeté ──────────
        const p2 = await call('PUT', `/calendar/sources/${idA}`, {
            url: URL_C,
        });
        assert.strictEqual(p2.status, 200);
        assert.strictEqual(p2.body.source.url, 'https://third.example/…');
        assert.strictEqual(p2.body.source.status.count, 0);
        assert.strictEqual(p2.body.source.status.lastOkAt, null);
        assert.strictEqual(
            readCfg().sources.find((s: any) => s.id === idA).url,
            URL_C,
        );
        const rf = await call('POST', `/calendar/sources/${idA}/refresh`);
        assert.strictEqual(rf.status, 200);
        assert.strictEqual(rf.body.source.status.count, 1);
        assert.strictEqual(
            (await call('POST', '/calendar/sources/nope/refresh')).status,
            404,
        );

        // ── Sources Google ───────────────────────────────────────────────────
        const gl = await call('GET', '/calendar/sources/google');
        assert.strictEqual(gl.status, 200);
        assert.deepStrictEqual(
            gl.body.calendars.map((x: any) => [x.id, x.used]),
            [
                ['me@gmail.com', true],
                ['fam@group', false],
            ],
        );
        const gu = await call('POST', '/calendar/sources', {
            kind: 'google',
            name: 'Unifié',
            calendarId: UNIFIED,
        });
        assert.strictEqual(gu.status, 400);
        const gp = await call('POST', '/calendar/sources', {
            kind: 'google',
            name: 'Commun',
            calendarId: 'prod-uni@group',
        });
        assert.strictEqual(gp.status, 400);
        assert.strictEqual(gp.body.error, 'Agenda Unifié : pas une source');
        assert.ok(
            !readCfg().sources.some(
                (s: any) => s.calendarId === 'prod-uni@group',
            ),
        );
        const dup = await call('POST', '/calendar/sources', {
            kind: 'google',
            name: 'Moi',
            calendarId: 'me@gmail.com',
        });
        assert.strictEqual(dup.status, 400);
        assert.strictEqual(dup.body.error, 'Agenda déjà ajouté');
        const fam = await call('POST', '/calendar/sources', {
            kind: 'google',
            name: 'Famille',
            role: 'famille',
            calendarId: 'fam@group',
        });
        assert.strictEqual(fam.status, 201, JSON.stringify(fam.body));
        await svc.idle();

        // ── isNew effacé par un PUT {} ───────────────────────────────────────
        const raw = readCfg();
        raw.sources.find((s: any) => s.id === fam.body.source.id).isNew = true;
        fs.writeFileSync(cfgFile, JSON.stringify(raw));
        const gn = await call('GET', '/calendar/sources');
        assert.strictEqual(
            gn.body.sources.find((s: any) => s.id === fam.body.source.id).isNew,
            true,
        );
        const pn = await call(
            'PUT',
            `/calendar/sources/${fam.body.source.id}`,
            {},
        );
        assert.strictEqual(pn.status, 200);
        assert.strictEqual(pn.body.source.isNew, false);
        assert.strictEqual(
            readCfg().sources.find((s: any) => s.id === fam.body.source.id)
                .isNew,
            undefined,
        );

        // ── DELETE : source et ses renommages ────────────────────────────────
        assert.strictEqual(
            (await call('DELETE', `/calendar/sources/${idA}`)).status,
            200,
        );
        assert.strictEqual(
            (await call('DELETE', `/calendar/sources/${idA}`)).status,
            404,
        );
        assert.strictEqual(readCfg().renames.length, 0);
        assert.ok(!readCfg().sources.some((s: any) => s.id === idA));

        // ── Unifié ───────────────────────────────────────────────────────────
        const st = await call('GET', '/calendar/unified/status');
        assert.strictEqual(st.status, 200);
        assert.strictEqual(st.body.enabled, false);
        assert.strictEqual(st.body.calendarId, UNIFIED);
        assert.ok(Array.isArray(st.body.pending));
        assert.ok('sync' in st.body);

        const off = await call('POST', '/calendar/unified/create');
        assert.strictEqual(off.status, 409);
        assert.strictEqual(
            off.body.error,
            'Écriture « Unifié » désactivée sur cette instance',
        );
        assert.ok(!toolCalls.some((t) => t.name === 'create_calendar'));

        const on = readCfg();
        on.unified = { enabled: true, calendarId: null };
        fs.writeFileSync(cfgFile, JSON.stringify(on));
        const made = await call('POST', '/calendar/unified/create');
        assert.strictEqual(made.status, 201, JSON.stringify(made.body));
        assert.strictEqual(made.body.calendarId, 'new-unified@group');
        const creates = toolCalls.filter((t) => t.name === 'create_calendar');
        assert.strictEqual(creates.length, 1);
        assert.deepStrictEqual(creates[0].args, { name: 'Unifié' });
        assert.strictEqual(readCfg().unified.calendarId, 'new-unified@group');
        assert.strictEqual(readCfg().unified.enabled, true);
        const twice = await call('POST', '/calendar/unified/create');
        assert.strictEqual(twice.status, 409);
        assert.strictEqual(twice.body.error, 'Agenda Unifié déjà créé');
        assert.strictEqual(
            toolCalls.filter((t) => t.name === 'create_calendar').length,
            1,
        );

        // ── Sans service : 503 ───────────────────────────────────────────────
        setCalendarSourcesService(null);
        const none = await call('GET', '/calendar/sources');
        assert.strictEqual(none.status, 503);
        assert.strictEqual(none.body.error, 'Agendas indisponibles');
        setCalendarSourcesService(svc);

        // ── Fichier illisible : 500, jamais écrasé ───────────────────────────
        fs.writeFileSync(cfgFile, '{cassé');
        assert.strictEqual(
            (await call('GET', '/calendar/sources')).status,
            500,
        );
        assert.strictEqual(
            (
                await call('POST', '/calendar/sources', {
                    kind: 'ics',
                    name: 'Y',
                    url: URL_B,
                })
            ).status,
            500,
        );
        assert.strictEqual(fs.readFileSync(cfgFile, 'utf8'), '{cassé');
    } finally {
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    console.log('calendar sources routes OK');
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});
