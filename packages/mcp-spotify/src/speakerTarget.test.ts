import assert from 'assert';
import { findSpeakerTarget } from './speakerTarget';

const SONO = { id: 'ultra', name: 'Sono', type: 'AVR' };
const CAST = { id: 'cast-sono', name: 'Sono', type: 'CastAudio' };
const TV = { id: 'tv', name: 'Téléviseur Salon', type: 'TV' };
const CAST_SONO = { name: 'Sono', host: '10.0.30.196', port: 8009 };
const CAST_HOME = { name: 'Google Home', host: '10.0.30.189', port: 8009 };

function deps(lists: unknown[][], cast: typeof CAST_SONO | null) {
    const seen = { reads: 0, casts: 0 };
    return {
        seen,
        getDevices: async () =>
            lists[Math.min(seen.reads++, lists.length - 1)] as any[],
        findCastDevice: async () => {
            seen.casts++;
            return cast;
        },
        sleep: async () => undefined,
    };
}

/** Réveil Cast de la Sono : rend l'identifiant, ou échoue. */
function waking(result: string | null | Error) {
    const wake = {
        calls: 0,
        wakeSono: async () => {
            wake.calls++;
            if (result instanceof Error) throw result;
            return result;
        },
    };
    return wake;
}

async function run(): Promise<void> {
    // Les anciens noms mènent à la Sono, par Spotify Connect.
    for (const name of ['Sono', 'sono', 'WiiM Ultra-65B6']) {
        const d = deps([[TV, SONO]], CAST_SONO);
        const t = await findSpeakerTarget(name, 'Sono', d);
        assert.deepStrictEqual(t, { kind: 'connect', device: SONO }, name);
    }

    // Endormie puis de retour : on l'attend, sans jamais passer par le flux
    // Cast maison, que l'app Spotify ne sait pas piloter.
    const late = deps([[TV], [TV], [TV], [TV], [TV, SONO]], CAST_SONO);
    assert.deepStrictEqual(await findSpeakerTarget('Sono', 'Sono', late), {
        kind: 'connect',
        device: SONO,
    });
    assert.strictEqual(late.seen.casts, 0);

    // Introuvable : un échec qui dit ce qui est visible, pas un repli Cast.
    const gone = deps([[TV]], CAST_SONO);
    assert.deepStrictEqual(await findSpeakerTarget('Sono', 'Sono', gone), {
        kind: 'missing',
        devices: [TV],
    });
    assert.strictEqual(gone.seen.casts, 0);

    // Les enceintes Cast pures gardent leur chemin, dès le premier essai.
    const home = deps([[TV, SONO]], CAST_HOME);
    assert.deepStrictEqual(
        await findSpeakerTarget('Google Home', 'Sono', home),
        { kind: 'cast', cast: CAST_HOME },
    );
    assert.strictEqual(home.seen.reads, 1);

    // La Sono existe deux fois chez Spotify. L'app du téléphone ne connaît que
    // l'appareil Cast : c'est lui qu'on ouvre, même si l'autre est visible.
    const asleep = deps(
        [
            [TV, SONO],
            [SONO, CAST],
        ],
        null,
    );
    const wake = waking('cast-sono');
    assert.deepStrictEqual(
        await findSpeakerTarget('Sono', 'Sono', {
            ...asleep,
            wakeSono: wake.wakeSono,
        }),
        { kind: 'connect', device: CAST },
    );
    assert.strictEqual(wake.calls, 1);

    // Déjà active en Cast : rien à ouvrir, on ne dérange pas la lecture.
    const active = { ...CAST, is_active: true };
    const noWake = waking('cast-sono');
    assert.deepStrictEqual(
        await findSpeakerTarget('Sono', 'Sono', {
            ...deps([[SONO, active]], null),
            wakeSono: noWake.wakeSono,
        }),
        { kind: 'connect', device: active },
    );
    assert.strictEqual(noWake.calls, 0);

    // Listée mais inactive : la liste de Spotify survit à la fermeture du
    // récepteur, on le rouvre.
    const stale = waking('cast-sono');
    await findSpeakerTarget('Sono', 'Sono', {
        ...deps([[CAST]], null),
        wakeSono: stale.wakeSono,
    });
    assert.strictEqual(stale.calls, 1);

    // Réveil impossible (jeton absent, enceinte injoignable) : la musique part
    // quand même, sur l'appareil Connect.
    for (const failure of [null, new Error('403')]) {
        assert.deepStrictEqual(
            await findSpeakerTarget('Sono', 'Sono', {
                ...deps([[TV, SONO]], null),
                wakeSono: waking(failure).wakeSono,
            }),
            { kind: 'connect', device: SONO },
        );
    }

    // … y compris quand Spotify liste encore l'appareil Cast, éteint.
    assert.deepStrictEqual(
        await findSpeakerTarget('Sono', 'Sono', {
            ...deps([[CAST, TV, SONO]], null),
            wakeSono: waking(new Error('délai')).wakeSono,
        }),
        { kind: 'connect', device: SONO },
    );

    // Les autres enceintes n'ouvrent jamais la Sono.
    const other = waking('cast-sono');
    await findSpeakerTarget('Téléviseur Salon', 'Sono', {
        ...deps([[TV, SONO]], null),
        wakeSono: other.wakeSono,
    });
    assert.strictEqual(other.calls, 0);
    console.log('All speakerTarget tests passed');
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});
