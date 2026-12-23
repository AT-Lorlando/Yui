import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-irrigation-run-'));
process.env.YUI_DATA_DIR = tmp;

import {
    updateIrrigationActive,
    writeIrrigationConfig,
    type IrrigationConfig,
} from '@yui/shared';
import { IrrigationRunner } from './runner';

const at = (d: number, h: number, m: number, s = 0) =>
    new Date(2026, 11, d, h, m, s).getTime();
const stateFile = path.join(tmp, 'state', 'irrigation-state.json');
const daily = [0, 1, 2, 3, 4, 5, 6];

function setConfig(edit: (c: IrrigationConfig) => void = () => undefined) {
    const c = {
        amounts: { petit: 20, normal: 60, grand: 120 },
        outputs: [
            {
                id: 'B',
                name: 'Bonsaï',
                role: 'vidange',
                used: true,
                programs: [
                    {
                        id: 'b',
                        days: daily,
                        time: '20:00',
                        seconds: 120,
                        enabled: true,
                    },
                ],
            },
            {
                id: 'V1',
                name: 'Fougère',
                role: 'arrosage',
                used: true,
                programs: [
                    {
                        id: 'v1',
                        days: [6],
                        time: '12:00',
                        seconds: 20,
                        enabled: true,
                    },
                ],
            },
            {
                id: 'V2',
                name: 'Monstera',
                role: 'arrosage',
                used: true,
                programs: [
                    {
                        id: 'v2',
                        days: daily,
                        time: '12:00',
                        seconds: 40,
                        enabled: true,
                    },
                ],
            },
        ],
    } as IrrigationConfig;
    edit(c);
    writeIrrigationConfig(c);
}

/** Orchestrateur simulé : horloge à la main, sorties qui se ferment à l'heure. */
function bench(start: number) {
    let now = start;
    const ends: Record<string, number> = {};
    const calls: string[] = [];
    const keys: string[] = [];
    const notes: string[] = [];
    const hooks: {
        start?: (id: string) => { isError: boolean; result: string } | void;
        status?: () => unknown;
        sleep?: () => void;
    } = {};
    const deps = {
        now: () => now,
        sleep: async (ms: number) => {
            hooks.sleep?.();
            now += ms;
        },
        notify: async (t: string) => {
            notes.push(t);
        },
        callTool: async (tool: string, args: Record<string, unknown> = {}) => {
            const id = String(args.target);
            if (tool === 'irrigation_start') {
                calls.push(`start ${id} ${args.seconds}`);
                // comme mcp-irrigation : un départ déjà fait n'est pas refait
                if (keys.includes(String(args.run)) && (ends[id] ?? 0) > 0)
                    return { isError: false, result: 'déjà lancée' };
                keys.push(String(args.run));
                const r = hooks.start?.(id);
                if (r) return r;
                ends[id] = now + Number(args.seconds) * 1000;
                return { isError: false, result: 'ok' };
            }
            if (tool === 'irrigation_stop') {
                calls.push(`stop ${id}`);
                ends[id] = 0;
                return { isError: false, result: 'ok' };
            }
            return {
                isError: false,
                result:
                    hooks.status?.() ??
                    ['B', 'V1', 'V2'].map((pump) => ({
                        pump,
                        active: (ends[pump] ?? 0) > now,
                        problem: null,
                    })),
            };
        },
    };
    return {
        deps,
        calls,
        keys,
        notes,
        hooks,
        ends,
        clock: () => now,
        set: (t: number) => {
            now = t;
        },
    };
}
const reset = () =>
    fs.rmSync(path.dirname(stateFile), { recursive: true, force: true });
const stopped = (id: string, at: number) =>
    updateIrrigationActive((a) => {
        a.stops[id] = at;
    });

async function run() {
    // samedi midi : l'une après l'autre, une seule fois, sans notification
    {
        reset();
        setConfig();
        const b = bench(at(19, 11, 59, 50));
        const r = new IrrigationRunner(b.deps);
        await r.tick();
        assert.deepStrictEqual(b.calls, []);
        b.set(at(19, 12, 0, 5));
        await r.tick();
        assert.deepStrictEqual(b.calls, ['start V1 20', 'start V2 40']);
        assert.ok(b.clock() >= at(19, 12, 0, 5) + 60_000);
        await r.tick();
        b.set(at(19, 12, 20));
        await r.tick();
        assert.strictEqual(b.calls.length, 2);
        assert.deepStrictEqual(b.notes, []);
    }

    // programme créé à 12:10 pour 12:00 : attend le lendemain
    {
        reset();
        setConfig((c) => (c.outputs[2].used = false));
        const b = bench(at(20, 12, 9));
        const r = new IrrigationRunner(b.deps);
        await r.tick();
        setConfig();
        b.set(at(20, 12, 10));
        await r.tick();
        assert.deepStrictEqual(b.calls, []);
        b.set(at(21, 12, 0, 3));
        // le 20 à 20:00 tombe dans l'absence : signalé, pas rattrapé
        await r.tick();
        assert.deepStrictEqual(b.calls, ['start V2 40']);
        assert.match(b.notes.join(), /Bonsaï.*20:00/);
    }

    // redémarrage à 12:00:30 : rattrapé une fois ; après 30 min : signalé
    {
        reset();
        setConfig();
        const b = bench(at(20, 11, 59, 40));
        await new IrrigationRunner(b.deps).tick();
        b.set(at(20, 12, 0, 30));
        await new IrrigationRunner(b.deps).tick();
        assert.deepStrictEqual(b.calls, ['start V2 40']);
        await new IrrigationRunner(b.deps).tick();
        assert.strictEqual(b.calls.length, 1);

        b.set(at(21, 13, 0));
        const c = bench(at(21, 13, 0));
        await new IrrigationRunner(c.deps).tick();
        assert.deepStrictEqual(c.calls, []);
        assert.strictEqual(c.notes.length, 1);
        assert.match(c.notes[0], /Monstera.*12:00/);
    }

    // redémarrage pendant la file : la suite est faite, l'arrêt en cours vérifié
    {
        reset();
        setConfig();
        const b = bench(at(19, 11, 59, 50));
        const r = new IrrigationRunner(b.deps);
        await r.tick();
        b.set(at(19, 12, 0, 1));
        let dies = true;
        b.hooks.sleep = () => {
            if (dies) throw new Error('process arrêté');
        };
        await r.tick();
        assert.deepStrictEqual(b.calls, ['start V1 20']);
        dies = false;
        await new IrrigationRunner(b.deps).tick();
        assert.deepStrictEqual(b.calls, ['start V1 20', 'start V2 40']);
        assert.deepStrictEqual(b.notes, []);
    }

    // sortie muette : 3 essais à une minute, une notification, et la suivante part
    {
        reset();
        setConfig();
        const b = bench(at(19, 11, 59, 50));
        const r = new IrrigationRunner(b.deps);
        await r.tick();
        b.set(at(19, 12, 0));
        b.hooks.start = (id) =>
            id === 'V1' ? { isError: true, result: 'muet' } : undefined;
        await r.tick();
        assert.deepStrictEqual(b.calls, [
            'start V1 20',
            'start V1 20',
            'start V1 20',
            'start V2 40',
        ]);
        assert.strictEqual(b.notes.length, 1);
        assert.match(b.notes[0], /Fougère/);
        assert.match(b.notes[0], /12:00/);
    }

    // vanne incertaine : pas refaite, dite avec sa minuterie, et la suivante
    // attend sa fin (deux vannes ne coulent pas ensemble)
    {
        reset();
        setConfig();
        const b = bench(at(19, 11, 59, 50));
        const r = new IrrigationRunner(b.deps);
        await r.tick();
        b.set(at(19, 12, 0));
        let v2At = 0;
        b.hooks.start = (id) => {
            if (id === 'V2') v2At = b.clock();
            return id === 'V1'
                ? {
                      isError: true,
                      result: 'Error: Fougère : ouverture incertaine, muet.',
                  }
                : undefined;
        };
        await r.tick();
        assert.deepStrictEqual(b.calls, ['start V1 20', 'start V2 40']);
        assert.ok(v2At >= at(19, 12, 0, 20), 'la suivante est partie trop tôt');
        assert.strictEqual(b.notes.length, 1);
        assert.match(b.notes[0], /Fougère.*12:00/);
        assert.match(b.notes[0], /minuterie/);
    }

    // pompe incertaine : dite, arrêtée par précaution, la suivante part
    {
        reset();
        setConfig();
        const b = bench(at(19, 19, 59, 50));
        const r = new IrrigationRunner(b.deps);
        await r.tick();
        b.set(at(19, 20, 0));
        b.hooks.start = () => ({
            isError: true,
            result: 'Error: Bonsaï : ouverture incertaine, muet.',
        });
        await r.tick();
        assert.deepStrictEqual(b.calls, ['start B 120']);
        assert.ok(b.clock() < at(19, 20, 1), 'a attendu une pompe arrêtée');
        assert.strictEqual(b.notes.length, 1);
        assert.match(b.notes[0], /Bonsaï.*20:00/);
        assert.match(b.notes[0], /précaution/);
    }

    // chaque départ garde la même clé, d'un essai à l'autre et après un redémarrage
    {
        reset();
        setConfig();
        const b = bench(at(20, 11, 59, 50));
        const r = new IrrigationRunner(b.deps);
        await r.tick();
        b.set(at(20, 12, 0));
        let dies = true;
        b.hooks.start = () => ({ isError: true, result: 'muet' });
        b.hooks.sleep = () => {
            if (dies) throw new Error('process arrêté');
        };
        await r.tick();
        dies = false;
        await new IrrigationRunner(b.deps).tick();
        assert.strictEqual(b.keys.length, 4);
        assert.strictEqual(new Set(b.keys).size, 1);
        assert.ok(b.keys[0].includes('v2'), b.keys[0]);
    }

    // « arrête tout » pendant la file : la suivante ne part pas, sans notification
    {
        reset();
        setConfig();
        const b = bench(at(19, 11, 59, 50));
        const r = new IrrigationRunner(b.deps);
        await r.tick();
        b.set(at(19, 12, 0));
        b.hooks.start = (id) => {
            if (id === 'V1') stopped('V2', b.clock() + 10_000);
        };
        await r.tick();
        assert.deepStrictEqual(b.calls, ['start V1 20']);
        assert.deepStrictEqual(b.notes, []);
    }

    // arrêt demandé entre deux essais : on n'insiste pas
    {
        reset();
        setConfig();
        const b = bench(at(20, 11, 59, 50));
        const r = new IrrigationRunner(b.deps);
        await r.tick();
        b.set(at(20, 12, 0));
        b.hooks.start = () => ({ isError: true, result: 'muet' });
        b.hooks.sleep = () => stopped('V2', b.clock());
        await r.tick();
        assert.deepStrictEqual(b.calls, ['start V2 40']);
        assert.deepStrictEqual(b.notes, []);
    }

    // un arrêt demandé avant l'heure n'annule pas le départ suivant
    {
        reset();
        setConfig();
        stopped('V2', at(20, 11, 59, 30));
        const b = bench(at(20, 11, 59, 50));
        const r = new IrrigationRunner(b.deps);
        await r.tick();
        b.set(at(20, 12, 0));
        await r.tick();
        assert.deepStrictEqual(b.calls, ['start V2 40']);
    }

    // arrêt en retard, lancé à la main ou non : une notification, une seule
    {
        reset();
        setConfig();
        const b = bench(at(20, 15, 0));
        updateIrrigationActive((a) => {
            a.ends.B = at(20, 14, 59, 30);
        });
        const r = new IrrigationRunner(b.deps);
        await r.tick();
        assert.deepStrictEqual(b.notes, []);
        b.set(at(20, 15, 2));
        await r.tick();
        b.set(at(20, 15, 3));
        await r.tick();
        assert.strictEqual(b.notes.length, 1);
        assert.match(b.notes[0], /Bonsaï.*arrêt non confirmé/);
    }

    // sortie prolongée à la main : le programme ne la coupe pas
    {
        reset();
        setConfig();
        const b = bench(at(20, 19, 59, 50));
        const r = new IrrigationRunner(b.deps);
        await r.tick();
        b.set(at(20, 20, 0));
        b.hooks.start = (id) => {
            b.ends[id] = Infinity;
            return { isError: false, result: 'ok' };
        };
        await r.tick();
        assert.deepStrictEqual(b.calls, ['start B 120']);
    }

    // durée raccourcie pendant l'attente : c'est la nouvelle qui vaut
    {
        reset();
        setConfig();
        const b = bench(at(19, 11, 59, 50));
        const r = new IrrigationRunner(b.deps);
        await r.tick();
        b.set(at(19, 12, 0));
        b.hooks.start = (id) => {
            if (id === 'V1')
                setConfig((c) => (c.outputs[2].programs[0].seconds = 10));
        };
        await r.tick();
        assert.deepStrictEqual(b.calls, ['start V1 20', 'start V2 10']);
    }

    // Yui s'arrête : plus aucun départ
    {
        reset();
        setConfig();
        const b = bench(at(19, 11, 59, 50));
        const r = new IrrigationRunner(b.deps);
        await r.tick();
        b.set(at(19, 12, 0));
        b.hooks.start = () => r.stop();
        await r.tick();
        assert.deepStrictEqual(b.calls, ['start V1 20']);
        b.hooks.start = undefined;
        await new IrrigationRunner(b.deps).tick();
        assert.deepStrictEqual(b.calls, ['start V1 20', 'start V2 40']);
    }

    // programme coupé pendant qu'il attend son tour : ne part pas
    {
        reset();
        setConfig();
        const b = bench(at(19, 11, 59, 50));
        const r = new IrrigationRunner(b.deps);
        await r.tick();
        b.set(at(19, 12, 0));
        b.hooks.start = (id) => {
            if (id === 'V1')
                setConfig((c) => (c.outputs[2].programs[0].enabled = false));
        };
        await r.tick();
        assert.deepStrictEqual(b.calls, ['start V1 20']);
    }
}

run()
    .then(() => console.log('IrrigationRunner : OK'))
    .catch((e) => {
        console.error(e);
        process.exitCode = 1;
    })
    .finally(() => fs.rmSync(tmp, { recursive: true, force: true }));
