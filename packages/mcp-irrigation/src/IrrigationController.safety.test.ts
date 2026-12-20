// Ce qui laisserait une sortie ouverte, l'ouvrirait deux fois, ou mentirait sur son état.
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-mcp-irrigation-s-'));
process.env.YUI_DATA_DIR = tmp;

import { readIrrigationActive, writeIrrigationConfig } from '@yui/shared';
import { IrrigationController } from './IrrigationController';
import { bench } from './testBench';

const limits = { openMs: 40, replyMs: 40, statusMs: 60 };
const never = () => new Promise<never>(() => undefined);
function setup() {
    const b = bench();
    const make = () => new IrrigationController({ ...b.deps, limits } as any);
    const c = make();
    const start = (req: Record<string, unknown>) => c.start(req as any);
    const opened = (order: string) => b.log.filter((l) => l === order).length;
    return { b, c, make, start, opened };
}

const cases: [string, () => Promise<void>][] = [
    [
        "une lecture sans réponse ne bloque pas l'arrêt de la pompe",
        async () => {
            const { b, c, start } = setup();
            await start({ target: 'B', seconds: 5 });
            b.hooks.get = never;
            await c.getStatus();
            b.hooks.get = undefined;
            await b.advance(5_000);
            assert.strictEqual(b.state.pompe[2], false);
        },
    ],
    [
        "l'arrêt automatique survit à sa propre lecture sans réponse",
        async () => {
            const { b, start } = setup();
            await start({ target: 'B', seconds: 5 });
            let lost = 1;
            b.hooks.get = () => (lost-- > 0 ? never() : undefined);
            await b.advance(5_000);
            assert.strictEqual(b.state.pompe[2], false);
        },
    ],
    [
        "l'arrêt de la pompe n'abandonne jamais, même après une longue coupure",
        async () => {
            const { b, start } = setup();
            await start({ target: 'B', seconds: 5 });
            b.down.add('pompe');
            let waits = 0;
            b.hooks.sleep = () => {
                if (++waits === 200) b.down.delete('pompe');
            };
            await b.advance(5_000);
            assert.strictEqual(b.state.pompe[2], false);
            assert.deepStrictEqual(readIrrigationActive().ends, {});
        },
    ],
    [
        'un arrêt demandé mais raté est retenté sans attendre la fin prévue',
        async () => {
            const { b, c, start } = setup();
            await start({ target: 'B', seconds: 600 });
            b.down.add('pompe');
            await assert.rejects(() => c.stop('B'), /Bonsaï.*non confirmé/);
            b.down.delete('pompe');
            await b.advance(1_000);
            assert.strictEqual(b.state.pompe[2], false);
        },
    ],
    [
        "une vanne restée fermée n'est pas annoncée en marche",
        async () => {
            const { b, start } = setup();
            b.hooks.set = (_d, _p, v) => (v === true ? 'drop' : undefined);
            await assert.rejects(
                () => start({ target: 'V1', seconds: 20 }),
                /Fougère.*fermée/,
            );
            await b.advance(0);
            assert.deepStrictEqual(readIrrigationActive().ends, {});
        },
    ],
    [
        "une vanne lente à s'ouvrir est attendue",
        async () => {
            const { b, start } = setup();
            let reads = 0;
            b.hooks.set = (_d, _p, v) => (v === true ? 'drop' : undefined);
            b.hooks.get = () => {
                if (++reads === 3) b.state.vannes[1] = true;
            };
            assert.match(
                await start({ target: 'V1', seconds: 20 }),
                /en marche/,
            );
        },
    ],
    [
        'ouverture incertaine : refermée, et jamais refaite pour le même départ',
        async () => {
            const { b, start, opened } = setup();
            let mute = false;
            b.hooks.set = (_d, _p, v) => {
                if (v !== true) return undefined;
                mute = true;
                return 'lost';
            };
            b.hooks.get = () => {
                if (mute) throw new Error('muet');
            };
            const run = { target: 'V2', seconds: 40, run: 'v2@1' };
            await assert.rejects(() => start(run), /ouverture incertaine/);
            mute = false;
            b.hooks.set = undefined;
            await b.advance(0);
            assert.strictEqual(b.state.vannes[2], false);
            await assert.rejects(() => start(run), /ouverture incertaine/);
            assert.strictEqual(opened('vannes:2=true'), 1);
            await start({ ...run, run: 'v2@2' });
            assert.strictEqual(opened('vannes:2=true'), 2);
        },
    ],
    [
        'le même départ demandé deux fois, même après un redémarrage, ne coule qu’une fois',
        async () => {
            const { b, make, start, opened } = setup();
            const run = { target: 'V2', seconds: 40, run: 'v2@3' };
            await start(run);
            await make().start(run as any);
            assert.strictEqual(opened('vannes:2=true'), 1);
            await start({ target: 'V2', seconds: 40 });
            assert.strictEqual(opened('vannes:2=true'), 2);
            await b.advance(60_000);
        },
    ],
    [
        'un départ jamais parti ou resté fermé peut être refait',
        async () => {
            const { b, start, opened } = setup();
            const run = { target: 'V1', seconds: 20, run: 'v1@4' };
            b.down.add('vannes');
            await assert.rejects(() => start(run));
            b.down.clear();
            b.hooks.set = (_d, _p, v) => (v === true ? 'drop' : undefined);
            await assert.rejects(() => start(run), /fermée/);
            b.hooks.set = undefined;
            await start(run);
            assert.strictEqual(b.state.vannes[1], true);
            assert.strictEqual(opened('vannes:1=true'), 2);
        },
    ],
    [
        'un ancien arrêt en attente ne referme pas une sortie relancée',
        async () => {
            const { b, start } = setup();
            await start({ target: 'A', seconds: 10 });
            const old = b.pending()[0].fn;
            const again = start({ target: 'A', seconds: 60 });
            const stale = old();
            await Promise.all([again, stale]);
            assert.strictEqual(b.state.pompe[1], true);
            await b.advance(60_000);
            assert.strictEqual(b.state.pompe[1], false);
        },
    ],
    [
        "« arrête tout » pendant « arrose tout » : les sorties suivantes ne s'ouvrent pas",
        async () => {
            const { b, c, start } = setup();
            let stopping: Promise<unknown> | undefined;
            b.hooks.set = (d, dps, v) => {
                if (d === 'pompe' && dps === 1 && v === true)
                    stopping = c.stop('all');
            };
            await start({ target: 'all', seconds: 20 }).catch(() => undefined);
            await stopping;
            assert.ok(!b.log.some((l) => /^vannes:[123]=true/.test(l)));
            assert.strictEqual(b.state.pompe[1], false);
        },
    ],
    [
        "l'arrêt demandé est noté pour annuler les départs en attente",
        async () => {
            const { b, c } = setup();
            b.down.add('vannes');
            await assert.rejects(() => c.stop('V1'));
            assert.strictEqual(
                (readIrrigationActive() as any).stops.V1 >= 1_000_000,
                true,
            );
        },
    ],
    [
        'appareil injoignable : la sortie lancée reste annoncée en marche',
        async () => {
            const { b, c, start } = setup();
            await start({ target: 'B', seconds: 120 });
            b.down.add('pompe');
            const st = await c.getStatus();
            assert.deepStrictEqual(
                st
                    .slice(0, 2)
                    .map((s) => [s.pump, s.active, s.remaining_seconds]),
                [
                    ['A', false, null],
                    ['B', true, 120],
                ],
            );
            assert.strictEqual(st[1].problem, 'injoignable');
            b.down.clear();
            await c.stop('all');
        },
    ],
    [
        'une lecture qui ne dit rien de la sortie ne vaut pas « fermée »',
        async () => {
            const { b, start } = setup();
            await start({ target: 'B', seconds: 5 });
            let partial = 1;
            b.hooks.get = () => (partial-- > 0 ? { 3: true } : undefined);
            await b.advance(5_000);
            assert.strictEqual(b.state.pompe[2], false);
        },
    ],
    [
        '« arrête tout » avec la passerelle éteinte reste court',
        async () => {
            const { b, c } = setup();
            b.down.add('vannes');
            b.state.pompe[1] = true;
            await assert.rejects(() => c.stop('all'), /Fougère/);
            assert.strictEqual(b.state.pompe[1], false);
            assert.ok(b.attempts.vannes <= 3, `${b.attempts.vannes} essais`);
        },
    ],
    [
        "si l'arrêt ne peut pas être noté, rien ne s'ouvre",
        async () => {
            const { b, start } = setup();
            const dir = path.join(tmp, 'state');
            fs.rmSync(dir, { recursive: true, force: true });
            fs.writeFileSync(dir, '');
            try {
                await assert.rejects(() => start({ target: 'B', seconds: 5 }));
                assert.ok(!b.log.includes('pompe:2=true'), b.log.join(' '));
            } finally {
                fs.rmSync(dir);
            }
        },
    ],
];

async function main() {
    writeIrrigationConfig({
        outputs: [
            { id: 'A', name: 'Jardinière', used: true },
            { id: 'B', name: 'Bonsaï', role: 'vidange', used: true },
            { id: 'V1', name: 'Fougère', used: true },
            { id: 'V2', name: 'Monstera', used: true },
        ],
        amounts: { petit: 20, normal: 60, grand: 120 },
    });
    let ko = 0;
    for (const [name, fn] of cases) {
        fs.rmSync(path.join(tmp, 'state'), { recursive: true, force: true });
        try {
            await Promise.race([
                fn(),
                new Promise((_, no) =>
                    setTimeout(() => no(new Error('bloqué')), 3000),
                ),
            ]);
            console.log(`ok  ${name}`);
        } catch (e) {
            ko++;
            console.log(`KO  ${name} — ${(e as Error).message.split('\n')[0]}`);
        }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(ko ? 1 : 0);
}
void main();
