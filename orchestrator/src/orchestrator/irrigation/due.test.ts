import assert from 'assert';
import type { IrrigationConfig } from '@yui/shared';
import { dueRuns } from './due';

// Décembre 2026 : le 19 est un samedi, le 20 un dimanche.
const at = (d: number, h: number, m: number, s = 0) =>
    new Date(2026, 11, d, h, m, s).getTime();
const cfg = (): IrrigationConfig => ({
    amounts: { petit: 20, normal: 60, grand: 120 },
    outputs: [
        {
            id: 'V1',
            name: 'A',
            role: 'arrosage',
            used: true,
            programs: [
                {
                    id: 'a',
                    days: [6],
                    time: '12:00',
                    seconds: 20,
                    enabled: true,
                },
            ],
        },
        {
            id: 'V2',
            name: 'B',
            role: 'arrosage',
            used: true,
            programs: [
                {
                    id: 'b',
                    days: [0, 1, 2, 3, 4, 5, 6],
                    time: '12:00',
                    seconds: 40,
                    enabled: true,
                },
            ],
        },
    ],
});
const ids = (c: IrrigationConfig, from: number, to: number) =>
    dueRuns(c, from, to).map((r) => r.outputId);

// samedi midi : les deux, dans l'ordre des sorties ; dimanche : la quotidienne
assert.deepStrictEqual(ids(cfg(), at(19, 11, 59, 50), at(19, 12, 0, 5)), [
    'V1',
    'V2',
]);
assert.deepStrictEqual(ids(cfg(), at(20, 11, 59), at(20, 12, 0)), ['V2']);
assert.deepStrictEqual(dueRuns(cfg(), at(20, 11, 59), at(20, 12, 0))[0], {
    outputId: 'V2',
    programId: 'b',
    at: at(20, 12, 0),
    seconds: 40,
});
// borne de départ exclue : jamais deux fois le même créneau
assert.deepStrictEqual(ids(cfg(), at(19, 12, 0), at(19, 12, 0, 45)), []);
// plusieurs jours : dans l'ordre du temps
assert.deepStrictEqual(ids(cfg(), at(18, 13, 0), at(20, 13, 0)), [
    'V1',
    'V2',
    'V2',
]);
// programme coupé, sortie non utilisée, fenêtre vide ou inversée
const off = cfg();
off.outputs[0].programs[0].enabled = false;
off.outputs[1].used = false;
assert.deepStrictEqual(ids(off, at(19, 11, 59), at(19, 12, 1)), []);
assert.deepStrictEqual(ids(cfg(), at(19, 12, 5), at(19, 11, 0)), []);
console.log('dueRuns : OK');
