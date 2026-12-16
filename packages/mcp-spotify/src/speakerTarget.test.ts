import assert from 'assert';
import { findSpeakerTarget } from './speakerTarget';

const SONO = { id: 'ultra', name: 'Sono', type: 'AVR' };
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
    console.log('All speakerTarget tests passed');
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});
