import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-irrigation-'));
process.env.YUI_DATA_DIR = tmp;
const file = path.join(tmp, 'config', 'irrigation.json');

import {
    IRRIGATION_CHANNELS,
    readIrrigationConfig,
    resolveOutputs,
    writeIrrigationConfig,
    type IrrigationConfig,
} from './irrigation';
import { categoryOf } from './dataPaths';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const put = (raw: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof raw === 'string' ? raw : JSON.stringify(raw));
};
const out = (c: IrrigationConfig, id: string) => {
    const o = c.outputs.find((x) => x.id === id);
    assert.ok(o, `sortie ${id} absente`);
    return o;
};

function run() {
    // sans fichier : toutes les sorties connues, aucune programmée, rien d'écrit
    const def = readIrrigationConfig();
    assert.deepStrictEqual(
        def.outputs.map((o) => o.id),
        IRRIGATION_CHANNELS.map((c) => c.id),
    );
    assert.ok(def.outputs.every((o) => o.programs.length === 0));
    assert.deepStrictEqual(def.amounts, { petit: 20, normal: 60, grand: 120 });
    assert.strictEqual(fs.existsSync(file), false);

    // ancien format : les noms et les durées sont gardés, les pompes restent utilisées
    put({
        pumps: {
            A: { name: 'Jardiniere', dps: 1 },
            B: { name: 'Bonsai', dps: 2 },
        },
        amounts: { petit: 15, normal: 45, grand: 90 },
    });
    const old = readIrrigationConfig();
    assert.strictEqual(out(old, 'A').name, 'Jardiniere');
    assert.strictEqual(out(old, 'B').name, 'Bonsai');
    assert.strictEqual(out(old, 'A').used, true);
    assert.strictEqual(out(old, 'V1').used, false);
    assert.strictEqual(old.amounts.normal, 45);

    // fichier illisible : défaut, sans l'écraser
    put('{ cassé');
    assert.strictEqual(readIrrigationConfig().outputs.length, 5);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '{ cassé');

    // configuration valide, relue à l'identique
    const cfg = clone(old);
    Object.assign(out(cfg, 'V1'), {
        name: '  Fougère ',
        used: true,
        programs: [
            { id: 'p1', days: [6], time: '12:00', seconds: 20, enabled: true },
        ],
    });
    Object.assign(out(cfg, 'V2'), { name: 'Monstera', used: true });
    Object.assign(out(cfg, 'B'), { role: 'vidange' });
    const saved = writeIrrigationConfig(cfg);
    assert.strictEqual(out(saved, 'V1').name, 'Fougère');
    assert.deepStrictEqual(readIrrigationConfig(), saved);

    // saisies refusées, avec un message qui dit quoi corriger
    const refused = (
        edit: (c: IrrigationConfig) => void,
        message: RegExp,
    ): void => {
        const c = clone(saved);
        edit(c);
        assert.throws(() => writeIrrigationConfig(c), message);
        assert.deepStrictEqual(readIrrigationConfig(), saved);
    };
    const prog = (c: IrrigationConfig) => out(c, 'V1').programs[0];
    refused((c) => (out(c, 'V1').name = ' '), /nom/i);
    refused((c) => (out(c, 'V2').name = 'fougere'), /même nom/i);
    refused((c) => (out(c, 'V2').name = 'Tout'), /réservé/i);
    refused((c) => (out(c, 'V2').role = 'autre' as never), /rôle/i);
    refused((c) => (prog(c).days = []), /jour/i);
    refused((c) => (prog(c).days = [7]), /jour/i);
    refused((c) => (prog(c).time = '24:00'), /heure/i);
    refused((c) => (prog(c).seconds = 0), /durée/i);
    refused((c) => (prog(c).seconds = 1801), /durée/i);
    refused((c) => (prog(c).seconds = 1.5), /durée/i);
    refused((c) => (c.amounts.grand = 5000), /durée/i);
    assert.throws(() => writeIrrigationConfig(null), /configuration/i);
    assert.throws(
        () => writeIrrigationConfig({ ...saved, outputs: [{ id: 'Z9' }] }),
        /Z9/,
    );
    // même nom sur une sortie non utilisée : sans conséquence
    const unused = clone(saved);
    Object.assign(out(unused, 'V3'), { name: 'Fougère', used: false });
    writeIrrigationConfig(unused);
    writeIrrigationConfig(saved);

    // cibles : « tout » n'arrose que ce qui s'arrose, mais arrête tout
    const ids = (t: string, a: 'start' | 'stop') =>
        resolveOutputs(t, saved, a).map((o) => o.id);
    assert.deepStrictEqual(ids('tout', 'start'), ['A', 'V1', 'V2']);
    assert.deepStrictEqual(ids('all', 'stop'), ['A', 'B', 'V1', 'V2', 'V3']);
    assert.deepStrictEqual(ids('fougere', 'start'), ['V1']);
    assert.deepStrictEqual(ids('BONSAÏ', 'start'), ['B']);
    assert.deepStrictEqual(ids('V2', 'start'), ['V2']);
    assert.throws(() => ids('cactus', 'start'), /cactus.*Fougère/s);

    assert.strictEqual(categoryOf('irrigation-state.json'), 'state');
    assert.strictEqual(categoryOf('irrigation-active.json'), 'state');
}

try {
    run();
    console.log('irrigation (modèle partagé) : OK');
} catch (e) {
    console.error(e);
    process.exitCode = 1;
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}
