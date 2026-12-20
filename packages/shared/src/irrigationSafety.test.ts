// Arrosage : ce qui enverrait de l'eau au mauvais endroit ou effacerait les programmes.
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-irrigation-safe-'));
process.env.YUI_DATA_DIR = tmp;

import * as shared from './index';

const { readIrrigationConfig, writeIrrigationConfig, resolveOutputs } = shared;
const api = shared as any;

const base = () => ({
    outputs: [
        { id: 'A', name: 'Jardinière', used: true },
        { id: 'B', name: 'Bonsaï', role: 'vidange', used: true },
        { id: 'V1', name: 'Fougère', used: true },
        { id: 'V2', name: 'Monstera', used: true },
    ] as any[],
    amounts: { petit: 20, normal: 60, grand: 120 },
});

const cases: [string, () => void][] = [
    [
        'un identifiant désigne toujours sa sortie, même si une autre en porte le nom',
        () => {
            const cfg = writeIrrigationConfig(base());
            const v2 = cfg.outputs.find((o) => o.id === 'V2');
            if (v2) v2.name = 'B';
            assert.deepStrictEqual(
                resolveOutputs('B', cfg, 'start').map((o) => o.id),
                ['B'],
            );
        },
    ],
    [
        "un nom égal à l'identifiant d'une autre sortie est refusé",
        () => {
            const c = base();
            c.outputs[3].name = 'b';
            assert.throws(() => writeIrrigationConfig(c), /« b »/);
            c.outputs[3].name = 'V2';
            writeIrrigationConfig(c);
        },
    ],
    [
        'une page ancienne ne peut pas effacer les vannes ni les programmes',
        () => {
            const before = writeIrrigationConfig(base());
            assert.throws(
                () =>
                    writeIrrigationConfig({
                        pumps: {
                            A: { name: 'Jardiniere', dps: 1 },
                            B: { name: 'Bonsai', dps: 2 },
                        },
                        amounts: { petit: 20, normal: 60, grand: 120 },
                    }),
                /recharge/i,
            );
            assert.deepStrictEqual(readIrrigationConfig(), before);
        },
    ],
    [
        'suivi des sorties en marche : vide par défaut, puis relu tel quel',
        () => {
            const empty = { ends: {}, runs: {}, stops: {} };
            assert.deepStrictEqual(api.readIrrigationActive(), empty);
            api.updateIrrigationActive((a: any) => {
                a.ends.B = 12;
                a.runs.B = { key: 'b@1', confirmed: false };
            });
            api.updateIrrigationActive((a: any) => (a.stops.V1 = 5));
            assert.deepStrictEqual(api.readIrrigationActive(), {
                ends: { B: 12 },
                runs: { B: { key: 'b@1', confirmed: false } },
                stops: { V1: 5 },
            });
        },
    ],
];

let ko = 0;
for (const [name, fn] of cases) {
    try {
        fn();
        console.log(`ok  ${name}`);
    } catch (e) {
        ko++;
        console.log(`KO  ${name} — ${(e as Error).message.split('\n')[0]}`);
    }
}
fs.rmSync(tmp, { recursive: true, force: true });
if (ko) process.exitCode = 1;
