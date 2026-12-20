import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-mcp-irrigation-'));
process.env.YUI_DATA_DIR = tmp;

import { readIrrigationActive, writeIrrigationConfig } from '@yui/shared';
import { IrrigationController } from './IrrigationController';
import { bench } from './testBench';
import { tuyaSettings } from './tuya';

const active = () => readIrrigationActive().ends;

async function run() {
    writeIrrigationConfig({
        outputs: [
            { id: 'A', name: 'Jardinière', used: true },
            { id: 'B', name: 'Bonsaï', role: 'vidange', used: true },
            { id: 'V1', name: 'Fougère', used: true },
            { id: 'V2', name: 'Monstera', used: true },
        ],
        amounts: { petit: 20, normal: 60, grand: 120 },
    });

    // vanne : la durée est posée dans l'appareil AVANT l'ouverture
    {
        const b = bench();
        const c = new IrrigationController(b.deps);
        const msg = await c.start({ target: 'fougere', seconds: 20 });
        assert.deepStrictEqual(b.log, ['vannes:17=20', 'vannes:1=true']);
        assert.match(msg, /Fougère.*20 s/);
        const st = await c.getStatus();
        assert.deepStrictEqual(
            st.map((s) => [s.pump, s.name, s.role, s.active, s.problem]),
            [
                ['A', 'Jardinière', 'arrosage', false, null],
                ['B', 'Bonsaï', 'vidange', false, null],
                ['V1', 'Fougère', 'arrosage', true, null],
                ['V2', 'Monstera', 'arrosage', false, null],
            ],
        );
        assert.strictEqual(st[2].remaining_seconds, 20);
        // l'appareil ferme tout seul : Yui vérifie, sans renvoyer d'ordre
        b.state.vannes[1] = false;
        await b.advance(30_000);
        assert.deepStrictEqual(b.log.slice(2), []);
        assert.deepStrictEqual(active(), {});
    }

    // vanne restée ouverte malgré son compte à rebours : Yui la ferme
    {
        const b = bench();
        const c = new IrrigationController(b.deps);
        await c.start({ target: 'V2', seconds: 40 });
        await b.advance(60_000);
        assert.strictEqual(b.state.vannes[2], false);
    }

    // pompe : arrêt tenu par Yui, quantités nommées comprises
    {
        const b = bench();
        const c = new IrrigationController(b.deps);
        await c.start({ target: 'Bonsaï', amount: 'grand' });
        await b.advance(119_000);
        assert.strictEqual(b.state.pompe[2], true);
        await b.advance(1_000);
        assert.strictEqual(b.state.pompe[2], false);
    }

    // l'arrêt de la pompe insiste si l'appareil ne répond pas
    {
        const b = bench();
        const c = new IrrigationController(b.deps);
        await c.start({ target: 'B', seconds: 5 });
        let fails = 3;
        b.hooks.set = () => {
            if (fails-- > 0) throw new Error('timeout');
        };
        await b.advance(5_000);
        assert.strictEqual(b.state.pompe[2], false);
        assert.deepStrictEqual(active(), {});
    }

    // relancer une sortie remplace l'arrêt prévu
    {
        const b = bench();
        const c = new IrrigationController(b.deps);
        await c.start({ target: 'A', seconds: 10 });
        await b.advance(5_000);
        await c.start({ target: 'A', seconds: 60 });
        await b.advance(20_000);
        assert.strictEqual(b.state.pompe[1], true);
        await b.advance(40_000);
        assert.strictEqual(b.state.pompe[1], false);
    }

    // « tout » n'ouvre pas la vidange, mais l'arrête
    {
        const b = bench();
        const c = new IrrigationController(b.deps);
        await c.start({ target: 'all', amount: 'petit' });
        assert.deepStrictEqual(
            [b.state.pompe[1], b.state.pompe[2], b.state.vannes[1]],
            [true, false, true],
        );
        b.state.pompe[2] = true;
        await c.stop('tout');
        assert.ok(
            [1, 2].every((d) => b.state.pompe[d] === false) &&
                [1, 2, 3].every((d) => b.state.vannes[d] === false),
        );
        assert.strictEqual(b.pending().length, 0);
        assert.deepStrictEqual(active(), {});
    }

    // réponse perdue mais sortie ouverte : l'arrosage continue, à sa durée
    {
        const b = bench();
        const c = new IrrigationController(b.deps);
        b.hooks.set = (_d, dps, v) =>
            dps === 1 && v === true ? 'lost' : undefined;
        assert.match(await c.start({ target: 'V1', seconds: 20 }), /Fougère/);
        assert.strictEqual(b.state.vannes[1], true);
        await b.advance(30_000);
        assert.strictEqual(b.state.vannes[1], false);
    }

    // un appareil muet n'empêche ni de voir ni d'arrêter l'autre
    {
        const b = bench();
        const c = new IrrigationController(b.deps);
        b.state.pompe[1] = true;
        b.down.add('vannes');
        const st = await c.getStatus();
        assert.deepStrictEqual(
            st.map((s) => [s.pump, s.active, s.problem]),
            [
                ['A', true, null],
                ['B', false, null],
                ['V1', false, 'injoignable'],
                ['V2', false, 'injoignable'],
            ],
        );
        await assert.rejects(() => c.stop('all'), /Vanne|Fougère/);
        assert.strictEqual(b.state.pompe[1], false);
        await assert.rejects(
            () => c.start({ target: 'V1', seconds: 5 }),
            /Fougère.*répond pas/,
        );
    }

    // un appareil qui ne répond jamais ne bloque pas la lecture de l'autre
    {
        const b = bench();
        const open = b.deps.open;
        const c = new IrrigationController({
            ...b.deps,
            limits: { openMs: 50, statusMs: 50 },
            open: (d) =>
                d === 'vannes' ? new Promise(() => undefined) : open(d),
        });
        const st = await Promise.race([
            c.getStatus(),
            new Promise<null>((r) => setTimeout(() => r(null), 1500)),
        ]);
        assert.ok(st, 'la lecture attend encore');
        assert.deepStrictEqual(
            st.map((s) => s.problem),
            [null, null, 'injoignable', 'injoignable'],
        );
    }

    // Yui redémarre pendant que la pompe tourne : arrêt à l'heure prévue
    {
        const b = bench();
        await new IrrigationController(b.deps).start({
            target: 'B',
            seconds: 120,
        });
        assert.ok(active().B);
        const left = b.pending().splice(0); // le process meurt, ses minuteries aussi
        assert.strictEqual(left.length, 1);
        await b.deps.sleep(30_000);
        new IrrigationController(b.deps).recover();
        await b.advance(89_000);
        assert.strictEqual(b.state.pompe[2], true);
        await b.advance(1_000);
        assert.strictEqual(b.state.pompe[2], false);

        // absente plus longtemps que la durée : coupée dès le retour
        await new IrrigationController(b.deps).start({
            target: 'B',
            seconds: 60,
        });
        b.pending().splice(0);
        await b.deps.sleep(600_000);
        new IrrigationController(b.deps).recover();
        await b.advance(0);
        assert.strictEqual(b.state.pompe[2], false);
        assert.deepStrictEqual(active(), {});
    }

    // durées refusées, niveau par défaut
    {
        const b = bench();
        const c = new IrrigationController(b.deps);
        await assert.rejects(
            () => c.start({ target: 'A', seconds: 0 }),
            /durée/i,
        );
        await assert.rejects(
            () => c.start({ target: 'A', amount: 'énorme' }),
            /niveau/i,
        );
        assert.deepStrictEqual(b.log, []);
        assert.match(await c.start({ target: 'A' }), /60 s/);
        await c.stop('all');
    }

    // réglages manquants : le message nomme les clés, jamais leurs valeurs
    assert.throws(
        () => tuyaSettings('vannes', { TUYA_GATEWAY_IP: '10.0.0.9' }),
        (e: Error) =>
            /TUYA_GATEWAY_ID, TUYA_GATEWAY_CID, TUYA_GATEWAY_KEY/.test(
                e.message,
            ) && !/10\.0\.0\.9/.test(e.message),
    );
    assert.deepStrictEqual(
        tuyaSettings('pompe', {
            TUYA_DEVICE_ID: 'i',
            TUYA_LOCAL_KEY: 'k',
            TUYA_DEVICE_IP: '1.2.3.4',
        }),
        { id: 'i', key: 'k', ip: '1.2.3.4', version: '3.3' },
    );
    {
        const c = new IrrigationController({
            open: async () => {
                tuyaSettings('vannes', {});
                throw new Error('inatteignable');
            },
        });
        const st = await c.getStatus();
        assert.ok(st.every((s) => s.problem === 'non configurée'));
    }
}

run()
    .then(() => console.log('IrrigationController : OK'))
    .catch((e) => {
        console.error(e);
        process.exitCode = 1;
    })
    .finally(() => fs.rmSync(tmp, { recursive: true, force: true }));
