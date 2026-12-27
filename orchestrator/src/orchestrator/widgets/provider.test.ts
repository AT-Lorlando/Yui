import assert from 'assert';
import {
    agendaWindowDays,
    createWidgetSummaryProvider,
    withDeadline,
} from './provider';
import { renderPoint } from '../point/view';

async function run(): Promise<void> {
    // withDeadline : valeur, erreur → null, retard → null
    assert.strictEqual(await withDeadline(async () => 3, 50), 3);
    assert.strictEqual(
        await withDeadline(async () => {
            throw new Error('x');
        }, 50),
        null,
    );
    assert.strictEqual(
        await withDeadline(() => {
            throw new Error('sync');
        }, 50),
        null,
    );
    assert.strictEqual(
        await withDeadline(
            () => new Promise((r) => setTimeout(() => r(1), 200)),
            30,
        ),
        null,
    );

    let clock = new Date(2026, 11, 1, 10, 0);
    const calls: string[] = [];
    let weatherFails = false;
    let techoFails = false;
    const provider = createWidgetSummaryProvider(
        {
            now: () => clock,
            callTool: async (name, args) => {
                calls.push(name);
                switch (name) {
                    case 'list_doors':
                        return [{ id: 1, stateName: 'locked' }];
                    case 'list_lights':
                        // Source lente : dépasse le délai → section null
                        return new Promise((r) =>
                            setTimeout(
                                () => r([{ room: 'Salon', on: true }]),
                                200,
                            ),
                        );
                    case 'get_current_weather':
                        if (weatherFails) throw new Error('down');
                        return { condition: 'Pluie', temperature_c: 6 };
                    case 'get_forecast':
                        return { forecast: [] };
                    case 'get_playback_state':
                        throw new Error('spotify KO');
                    case 'wiim_status':
                        return {
                            controller: 'idle',
                            playing: false,
                            volume: 20,
                        };
                    case 'list_postits':
                        return [{ id: 'p1', title: 'Pain', ageDays: 1 }];
                    case 'list_tasks':
                        assert.strictEqual(args?.state, 'in_progress');
                        return { total: 0, shown: 0, tasks: [] };
                    default:
                        throw new Error(`outil inattendu ${name}`);
                }
            },
            presenceState: () => 'away',
            dayPlans: async (from, days) => {
                assert.strictEqual(from, '2026-12-01');
                assert.strictEqual(days, 2);
                return [
                    { date: '2026-12-01', mode: 'remote', reason: 'semaine' },
                    { date: '2026-12-02', mode: 'onsite', reason: 'semaine' },
                ];
            },
            agenda: async () => {
                throw new Error('agenda KO');
            },
            wakeups: () => [],
            timers: () => [],
            parcels: () => [],
            mailTriage: () => null,
            heldCount: () => 4,
            tasks: async () => {
                if (techoFails) throw new Error('Techō injoignable');
                return [];
            },
            point: async () => renderPoint(null, [], clock),
        },
        { deadlineMs: 50 },
    );

    const s1 = await provider();
    assert.deepStrictEqual(s1.door, { id: 1, name: null, state: 'locked' });
    assert.strictEqual(s1.lights, null, 'source lente → null');
    assert.deepStrictEqual(s1.presence, { state: 'away' });
    assert.strictEqual(s1.weather!.icon, 'rain');
    assert.strictEqual(s1.days!.length, 2);
    assert.strictEqual(s1.days![0].agendaOk, false, 'agenda KO → plan seul');
    assert.strictEqual(
        s1.player!.controller,
        'idle',
        'Spotify KO, WiiM suffit',
    );
    assert.deepStrictEqual(s1.mail, {
        flagged: [],
        more: 0,
        newSenders: 0,
        held: 4,
    });
    assert.deepStrictEqual(s1.timers, []);
    assert.strictEqual(s1.wakeup, null);
    assert.deepStrictEqual(s1.todos!.postits, [
        { id: 'p1', title: 'Pain', ageDays: 1 },
    ]);
    assert.deepStrictEqual(s1.tasks, { items: [], more: 0 });
    assert.ok(!s1.failed.includes('tasks'));
    assert.strictEqual(s1.point, null);
    assert.ok(!s1.failed.includes('point'));
    assert.strictEqual(s1.agenda, null, 'agenda KO → section en échec');
    assert.ok(s1.failed.includes('agenda'));
    assert.ok(
        !calls.some((c) => /^(turn|set|lock|unlock|play|pause)/.test(c)),
        'lecture seule',
    );

    // Météo en cache : pas de nouvel appel dans les 10 min
    const weatherCalls = () =>
        calls.filter((c) => c === 'get_current_weather').length;
    clock = new Date(2026, 11, 1, 10, 5);
    techoFails = true;
    const s2 = await provider();
    assert.strictEqual(weatherCalls(), 1, 'cache 10 min');
    // Techō injoignable : en échec, jamais « rien à faire ».
    assert.strictEqual(s2.tasks, null);
    assert.ok(s2.failed.includes('tasks'));
    // Après 10 min, relue ; la source tombe → dernière valeur (< 1 h)
    clock = new Date(2026, 11, 1, 10, 11);
    weatherFails = true;
    const s3 = await provider();
    assert.strictEqual(weatherCalls(), 2);
    assert.strictEqual(s3.weather!.temp, 6, 'repli sur le cache');
    // Au-delà d'une heure sans succès → null
    clock = new Date(2026, 11, 1, 11, 30);
    const s4 = await provider();
    assert.strictEqual(s4.weather, null);

    // Fenêtre d'agenda : jusqu'à la fin du mois suivant, ≤ 62 jours.
    assert.strictEqual(agendaWindowDays(new Date(2026, 11, 1, 10)), 62);
    assert.strictEqual(agendaWindowDays(new Date(2026, 11, 31, 23)), 32);
    assert.strictEqual(agendaWindowDays(new Date(2026, 0, 31)), 29);
    assert.strictEqual(agendaWindowDays(new Date(2026, 6, 1)), 62);

    console.log('widgets/provider.test.ts OK');
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});
