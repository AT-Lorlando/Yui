// Connecteur calendar branché sur le VRAI service des sources : un changement
// de la liste des sources (source ajoutée encore en lecture, URL changée) ne
// doit jamais produire une vague de « nouveau » ou d'« annulé ».
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-calendar-baseline-'));
process.env.YUI_DATA_DIR = tmp;

/* eslint-disable @typescript-eslint/no-var-requires */
const { CalendarSourcesService } = require('./service');
const { setCalendarSources } = require('./registry');
const { calendarConnector } = require('../proactive/connectors/calendar');
const { ConnectorState } = require('../proactive/connectorState');
/* eslint-enable @typescript-eslint/no-var-requires */

const UNIFIED = 'unified@group';
const URL_A = 'https://ics.example/a/secret.ics';
const URL_A2 = 'https://ics.example/a/refreshed.ics';
const URL_B = 'https://ics.example/b/secret.ics';
// Source témoin, toujours lue : la vue n'est jamais vide (une vue vide garde
// l'instantané précédent et masquerait les « annulé »).
const URL_C = 'https://ics.example/c/secret.ics';

function icsSource(id: string, url: string) {
    return {
        id,
        name: id.toUpperCase(),
        color: '#112233',
        role: 'perso',
        kind: 'ics',
        url,
        enabled: true,
        copyToUnified: true,
    };
}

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

const now = new Date(2026, 11, 1, 9, 0); // 01/12/2026 09:00 local

const bodies: Record<string, string> = {
    [URL_A]: ics(
        { uid: 'a1', title: 'Dentiste', at: '20261215T100000' },
        { uid: 'a2', title: 'Concert', at: '20261218T203000' },
    ),
    [URL_A2]: ics(
        { uid: 'a1', title: 'Dentiste', at: '20261215T100000' },
        { uid: 'a2', title: 'Concert', at: '20261218T203000' },
    ),
    [URL_C]: ics({ uid: 'c1', title: 'Kiné', at: '20261216T080000' }),
    [URL_B]: ics(
        { uid: 'b1', title: 'Gala', at: '20261220T190000' },
        { uid: 'b2', title: 'Opéra', at: '20261222T200000' },
    ),
};

// Lectures retenues tant que la porte n'est pas ouverte.
const gates = new Map<string, { open: () => void; p: Promise<void> }>();
function gate(url: string): () => void {
    let open!: () => void;
    const p = new Promise<void>((r) => (open = r));
    gates.set(url, { open, p });
    return () => {
        gates.delete(url);
        open();
    };
}

const fakeFetch = (async (url: unknown) => {
    const u = String(url);
    const g = gates.get(u);
    if (g) await g.p;
    return new Response(bodies[u] ?? '', { status: 200 });
}) as unknown as typeof fetch;

const callTool = async (name: string) => {
    if (name === 'list_calendars')
        return {
            calendars: [
                {
                    id: UNIFIED,
                    name: 'Unifié',
                    primary: true,
                    access_role: 'owner',
                    color: null,
                },
            ],
        };
    throw new Error(`outil inattendu : ${name}`);
};

function ctx(state: any) {
    return {
        // Fermeture neuve : le cache d'agenda est par fonction callTool.
        callTool: async () => null,
        settings: { remindMinutesBefore: 30 },
        state,
        presence: () => 'home',
        now: () => now.getTime(),
        log: { info: () => {}, warn: () => {} },
    };
}

const keys = (evs: Array<{ key: string }>) =>
    evs.map((e) => e.key.replace(/-[0-9a-f]{8}$/, ''));

async function scenario(
    label: string,
    urlA: string,
    change: (svc: any) => () => void,
): Promise<void> {
    const dir = path.join(tmp, label);
    process.env.YUI_DATA_DIR = dir;
    fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
    fs.writeFileSync(
        path.join(dir, 'config', 'calendar-sources.json'),
        JSON.stringify({
            sources: [icsSource('a', URL_A), icsSource('c', URL_C)],
            renames: [],
            unmerge: [],
            unified: { enabled: false, calendarId: UNIFIED },
            knownGoogle: [UNIFIED],
        }),
    );
    const svc = new CalendarSourcesService({
        callTool,
        now: () => now,
        fetch: fakeFetch,
        instanceId: () => 'dev',
    });
    setCalendarSources(svc);
    try {
        svc.start();
        await svc.idle();
        assert.ok(svc.ready(), `${label} : prêt`);
        const state = new ConnectorState();
        assert.deepStrictEqual(
            await calendarConnector.events(ctx(state)),
            [],
            `${label} : premier poll silencieux`,
        );

        // Changement de sources, lecture encore en cours.
        const release = change(svc);
        assert.deepStrictEqual(
            keys(await calendarConnector.events(ctx(state))),
            [],
            `${label} : rien pendant la lecture en attente`,
        );

        // La lecture aboutit : toujours rien.
        release();
        await svc.idle();
        assert.deepStrictEqual(
            keys(await calendarConnector.events(ctx(state))),
            [],
            `${label} : rien à la première lecture de la source`,
        );

        // Témoin : un vrai ajout lointain sur A reste annoncé.
        bodies[urlA] = ics(
            { uid: 'a1', title: 'Dentiste', at: '20261215T100000' },
            { uid: 'a2', title: 'Concert', at: '20261218T203000' },
            { uid: 'a3', title: 'Théâtre', at: '20261228T200000' },
        );
        await svc.refresh('a');
        assert.deepStrictEqual(
            keys(await calendarConnector.events(ctx(state))),
            ['agenda-ics:a:a3-new'],
            `${label} : un ajout réel reste un « nouveau »`,
        );
    } finally {
        svc.stop();
        setCalendarSources(null);
    }
}

(async () => {
    // (a) Source ajoutée, première lecture en attente.
    await scenario('added', URL_A, (svc) => {
        const release = gate(URL_B);
        svc.mutate((cfg: any) => {
            cfg.sources.push(icsSource('b', URL_B));
        });
        return release;
    });

    // (b) URL de A changée (lien Outlook rafraîchi), relecture en attente.
    await scenario('url', URL_A2, (svc) => {
        const release = gate(URL_A2);
        svc.mutate((cfg: any) => {
            cfg.sources[0].url = URL_A2;
        });
        return release;
    });

    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('connectorBaseline: ok');
})().catch((e) => {
    console.error(e);
    process.exit(1);
});
