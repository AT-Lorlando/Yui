// Écrivain de « Unifié » (callTool simulé, sans timers, sans Google réel).
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-unified-sync-'));
process.env.YUI_DATA_DIR = tmp;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { UnifiedWriter } = require('./unifiedSync');
import type { UnifiedDesired, UnifiedTaggedEvent } from './unified';

const now = () => new Date(2026, 10, 28, 10, 0);
const statusFile = path.join(tmp, 'state', 'calendar-unified-sync.json');

type Call = { name: string; args: Record<string, unknown> };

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

function fakeTool(opts: {
    events?: unknown[];
    listFails?: boolean;
    listMalformed?: boolean;
    listDelayMs?: number;
    failCreateTitle?: string;
    deleteError?: string;
}) {
    const calls: Call[] = [];
    const callTool = async (
        name: string,
        args: Record<string, unknown> = {},
    ) => {
        calls.push({ name, args });
        if (name === 'list_tagged_events') {
            if (opts.listDelayMs)
                await new Promise((r) => setTimeout(r, opts.listDelayMs));
            if (opts.listFails) throw new Error('quota dépassé');
            if (opts.listMalformed) return { events: [{ id: 3 }] };
            return { events: opts.events ?? [] };
        }
        if (name === 'delete_event' && opts.deleteError)
            throw new Error(opts.deleteError);
        if (name === 'create_event' && args.title === opts.failCreateTitle)
            throw new Error('Google 500');
        return { ok: true, id: 'new' };
    };
    return { calls, callTool };
}

function writer(
    tool: ReturnType<typeof fakeTool>,
    o: {
        enabled?: boolean;
        calendarId?: string | null;
        events?: UnifiedDesired[];
        frozen?: string[];
        instance?: () => string;
    } = {},
) {
    return new UnifiedWriter({
        callTool: tool.callTool,
        now,
        instanceId: o.instance ?? (() => 'prod'),
        config: () => ({
            enabled: o.enabled ?? true,
            calendarId:
                o.calendarId === undefined ? 'unified@group' : o.calendarId,
        }),
        desired: () => ({
            events: o.events ?? [],
            frozen: o.frozen ?? [],
        }),
    });
}

const writes = (calls: Call[]) =>
    calls.filter((c) =>
        ['create_event', 'update_event', 'delete_event'].includes(c.name),
    );

async function main() {
    // Désactivé, ou pas d'agenda : aucun appel du tout.
    {
        const t = fakeTool({});
        const st = await writer(t, {
            enabled: false,
            events: [want({ key: 'k' })],
        }).runOnce();
        assert.strictEqual(t.calls.length, 0);
        assert.strictEqual(st.ok, false);
        assert.strictEqual(st.error, 'désactivé');
    }
    {
        const t = fakeTool({});
        const st = await writer(t, {
            calendarId: null,
            events: [want({ key: 'k' })],
        }).runOnce();
        assert.strictEqual(t.calls.length, 0);
        assert.strictEqual(st.ok, false);
    }

    // Identifiant d'instance illisible : aucune écriture.
    {
        const t = fakeTool({});
        const st = await writer(t, {
            events: [want({ key: 'k' })],
            instance: () => {
                throw new Error('instance-id.json : id absent');
            },
        }).runOnce();
        assert.strictEqual(writes(t.calls).length, 0);
        assert.strictEqual(st.ok, false);
    }

    // Listing en échec ou malformé : aucune création / modif / suppression.
    for (const bad of [{ listFails: true }, { listMalformed: true }]) {
        const t = fakeTool(bad);
        const st = await writer(t, {
            events: [want({ key: 'k' })],
        }).runOnce();
        assert.strictEqual(writes(t.calls).length, 0, JSON.stringify(bad));
        assert.strictEqual(st.ok, false);
        assert.ok(st.error);
    }

    // Listing restreint à « Unifié », tag yuiUnified, horizon 92 j.
    // Création : privateProperties {yuiUnified, yuiInstance, yuiSources},
    // jamais yuiRule.
    {
        const t = fakeTool({});
        const st = await writer(t, {
            events: [
                want({ key: 'k1', location: 'Teams', description: 'd' }),
                want({
                    key: 'k2',
                    title: 'Vacances',
                    allDay: true,
                    date: '2026-12-20',
                    endDate: '2026-12-24',
                    start: null,
                    durationMin: null,
                }),
                want({
                    key: 'k3',
                    title: 'Férié',
                    allDay: true,
                    date: '2026-12-25',
                    start: null,
                    durationMin: null,
                }),
            ],
        }).runOnce();
        const list = t.calls.find((c) => c.name === 'list_tagged_events')!;
        assert.deepStrictEqual(list.args, {
            tag: 'yuiUnified',
            calendarId: 'unified@group',
            startDate: '2026-11-28',
            endDate: '2027-02-28',
        });
        const creates = t.calls.filter((c) => c.name === 'create_event');
        assert.strictEqual(creates.length, 3);
        assert.strictEqual(st.created, 3);
        assert.strictEqual(st.ok, true);
        const c1 = creates.find(
            (c) =>
                (c.args.privateProperties as Record<string, string>)
                    .yuiUnified === 'k1',
        )!;
        assert.deepStrictEqual(c1.args.privateProperties, {
            yuiUnified: 'k1',
            yuiInstance: 'prod',
            yuiSources: 'perso',
        });
        assert.ok(!('yuiRule' in (c1.args.privateProperties as object)));
        assert.strictEqual(c1.args.calendarId, 'unified@group');
        assert.strictEqual(c1.args.startDateTime, '2026-12-01T14:00:00');
        assert.strictEqual(c1.args.endDateTime, '2026-12-01T15:00:00');
        assert.strictEqual(c1.args.location, 'Teams');
        assert.strictEqual(c1.args.description, 'd');
        const c2 = creates.find((c) => c.args.title === 'Vacances')!;
        // Fin exclusive Google : dernier jour + 1.
        assert.strictEqual(c2.args.startDate, '2026-12-20');
        assert.strictEqual(c2.args.endDate, '2026-12-25');
        const c3 = creates.find((c) => c.args.title === 'Férié')!;
        assert.strictEqual(c3.args.endDate, '2026-12-26');
        for (const c of creates)
            assert.ok(!('yuiRule' in (c.args.privateProperties as object)));
    }

    // Mise à jour et suppression sur l'agenda configuré ; 404 = retiré.
    {
        const t = fakeTool({
            events: [
                tagged({ yuiUnified: 'k1', title: 'Modifié à la main' }),
                tagged({ yuiUnified: 'gone' }),
            ],
            deleteError: 'Request failed with status code 410',
        });
        const st = await writer(t, {
            events: [want({ key: 'k1' })],
        }).runOnce();
        const upd = t.calls.find((c) => c.name === 'update_event')!;
        assert.strictEqual(upd.args.eventId, 'ev-k1');
        assert.strictEqual(upd.args.calendarId, 'unified@group');
        assert.strictEqual(upd.args.title, 'Point');
        assert.strictEqual(upd.args.location, '');
        assert.strictEqual(upd.args.description, 'Sources : Perso');
        // Les sources membres suivent (rattrape un ancien événement sans elles).
        assert.deepStrictEqual(upd.args.privateProperties, {
            yuiSources: 'perso',
        });
        const del = t.calls.find((c) => c.name === 'delete_event')!;
        assert.deepStrictEqual(del.args, {
            calendarId: 'unified@group',
            eventId: 'ev-gone',
        });
        assert.deepStrictEqual([st.updated, st.removed, st.ok], [1, 1, true]);
    }

    // Source gelée (en échec ou jamais lue) : seuls SES événements restent ;
    // ceux des sources saines partent ; créations quand même.
    {
        const t = fakeTool({
            events: [
                tagged({ yuiUnified: 'gone', yuiSources: ['perso'] }),
                tagged({ yuiUnified: 'frozen', yuiSources: ['outlook'] }),
                // Ancien format (pas de sources) : listing sans le champ.
                {
                    ...tagged({ yuiUnified: 'legacy' }),
                    yuiSources: undefined,
                },
            ],
        });
        const st = await writer(t, {
            events: [want({ key: 'k1' })],
            frozen: ['outlook'],
        }).runOnce();
        assert.deepStrictEqual(
            t.calls
                .filter((c) => c.name === 'delete_event')
                .map((c) => c.args.eventId),
            ['ev-gone'],
        );
        assert.strictEqual(st.created, 1);
        assert.strictEqual(st.ok, true);
    }

    // Une création en échec n'arrête pas la suivante.
    {
        const t = fakeTool({ failCreateTitle: 'A' });
        const st = await writer(t, {
            events: [
                want({ key: 'a', title: 'A' }),
                want({ key: 'b', title: 'B' }),
            ],
        }).runOnce();
        assert.strictEqual(
            t.calls.filter((c) => c.name === 'create_event').length,
            2,
        );
        assert.strictEqual(st.created, 1);
        assert.strictEqual(st.ok, false);
        assert.ok(/A/.test(st.error));
    }

    // Deux request() pendant un run lent → exactement un run de plus.
    {
        const t = fakeTool({ listDelayMs: 40 });
        const w = writer(t, { events: [] });
        w.request();
        w.request();
        w.request();
        await new Promise((r) => setTimeout(r, 200));
        assert.strictEqual(
            t.calls.filter((c) => c.name === 'list_tagged_events').length,
            2,
        );
    }

    // Statut persisté et relu par une nouvelle instance.
    {
        const t = fakeTool({});
        await writer(t, { events: [want({ key: 'z' })] }).runOnce();
        const onDisk = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
        assert.strictEqual(onDisk.ok, true);
        assert.strictEqual(onDisk.created, 1);
        const again = writer(fakeTool({}));
        assert.strictEqual(again.status().created, 1);
        assert.strictEqual(typeof again.status().at, 'string');
    }

    console.log('calendarSources/unifiedSync OK');
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
