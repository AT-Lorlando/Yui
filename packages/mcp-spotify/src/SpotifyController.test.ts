import assert from 'assert';
import { SpotifyController } from './SpotifyController';

const HASH = '147740448c0ed38946685ec2fe9273a55a576284';

function fakeApi(opts: { active: boolean }) {
    const volumes: unknown[][] = [];
    return {
        volumes,
        getMyDevices: async () => ({
            body: {
                devices: [
                    { id: 'tv', name: 'Téléviseur Salon', type: 'TV' },
                    { id: HASH, name: HASH, type: 'AVR' },
                ],
            },
        }),
        getMyCurrentPlaybackState: async () => ({
            body: {
                is_playing: true,
                item: { name: 'Oii', artists: [{ name: 'Montee' }] },
                device: { name: HASH, type: 'AVR', volume_percent: 24 },
            },
        }),
        setVolume: async (...args: unknown[]) => {
            volumes.push(args);
            if (!opts.active && args.length < 2)
                throw Object.assign(new Error('NO_ACTIVE_DEVICE'), {
                    statusCode: 404,
                });
        },
    };
}

async function run(): Promise<void> {
    const api = fakeApi({ active: true });
    const c = new SpotifyController(api as any);

    // L'app et les widgets affichent « Sono », pas l'identifiant.
    assert.deepStrictEqual(
        (await c.getDevices()).map((d) => [d.id, d.name]),
        [
            ['tv', 'Téléviseur Salon'],
            [HASH, 'Sono'],
        ],
    );
    assert.strictEqual((await c.getPlaybackState()).device.name, 'Sono');

    // Volume : l'appareil actif d'abord…
    await c.setVolume(30);
    assert.deepStrictEqual(api.volumes, [[30]]);

    // … et la Sono quand rien ne joue (action « Volume » d'une scène).
    const idle = fakeApi({ active: false });
    await new SpotifyController(idle as any).setVolume(30);
    assert.deepStrictEqual(idle.volumes, [[30], [30, { device_id: HASH }]]);
    console.log('All SpotifyController tests passed');
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});
