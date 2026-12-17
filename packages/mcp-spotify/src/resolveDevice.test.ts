import assert from 'assert';
import {
    isSono,
    mergeSono,
    readableDeviceName,
    resolveSpeakerDevice,
} from './resolveDevice';

function run(): void {
    const devices = [
        { id: '1', name: 'WiiM Ultra-65B6', type: 'AVR' },
        { id: '2', name: 'iPhone de Jérémy', type: 'Smartphone' },
    ] as any;
    assert.strictEqual(
        resolveSpeakerDevice(devices, 'wiim ultra-65b6')?.id,
        '1',
    );
    assert.strictEqual(resolveSpeakerDevice(devices, 'WiiM')?.id, '1');
    // Repli AVR : uniquement sur demande explicite (enceinte par défaut).
    assert.strictEqual(
        resolveSpeakerDevice(devices, 'Sono', { avrFallback: true })?.id,
        '1',
    );
    // Sans repli, un nom inconnu ne doit JAMAIS capturer l'AVR — sinon
    // « Google Home » jouait sur la Sono et le réveil Cast ne courait pas.
    assert.strictEqual(resolveSpeakerDevice(devices, 'Sono'), undefined);
    assert.strictEqual(resolveSpeakerDevice(devices, 'Google Home'), undefined);
    assert.strictEqual(
        resolveSpeakerDevice(devices, 'Google Home', { avrFallback: true })?.id,
        '1',
        'avec repli explicite, comportement historique conservé',
    );
    assert.strictEqual(resolveSpeakerDevice([], 'WiiM'), undefined);
    const two = [
        { id: 'a', name: 'A', type: 'AVR' },
        { id: 'b', name: 'B', type: 'AVR' },
    ] as any;
    assert.strictEqual(
        resolveSpeakerDevice(two, 'zzz', { avrFallback: true }),
        undefined,
    );
    // La Sono s'annonce sous son identifiant : le nom choisi avant le
    // renommage (gardé par l'app) doit rester valable.
    const hash = '147740448c0ed38946685ec2fe9273a55a576284';
    assert.strictEqual(
        resolveSpeakerDevice([{ id: hash, name: 'Sono', type: 'AVR' }], hash)
            ?.id,
        hash,
    );

    // Tous les noms que la Sono a portés, sans capturer d'autres enceintes.
    for (const n of ['Sono', 'sono', 'la sono', 'WiiM', 'WiiM Ultra-65B6'])
        assert.strictEqual(isSono(n), true, n);
    for (const n of ['Google Home', 'Salon', 'Sonos One', 'Les enceintes'])
        assert.strictEqual(isSono(n), false, n);

    // La Sono a deux appareils Spotify (Cast et Connect) : une seule entrée,
    // celle qui joue, sinon la Cast, que l'app du téléphone connaît.
    const connect = { id: 'c', name: 'Sono', type: 'AVR', is_active: false };
    const cast = { id: 'k', name: 'Sono', type: 'CastAudio', is_active: false };
    const tv = { id: 't', name: 'Téléviseur Salon', type: 'TV' };
    assert.deepStrictEqual(mergeSono([tv, connect, cast]), [tv, cast]);
    assert.deepStrictEqual(mergeSono([cast, tv]), [cast, tv]);
    assert.deepStrictEqual(mergeSono([connect, tv]), [connect, tv]);
    const playing = { ...connect, is_active: true };
    assert.deepStrictEqual(mergeSono([playing, cast, tv]), [playing, tv]);
    // Même préférence quand un nom désigne les deux.
    assert.strictEqual(resolveSpeakerDevice([connect, cast], 'Sono'), cast);
    assert.strictEqual(resolveSpeakerDevice([cast, playing], 'Sono'), playing);

    // Nom lisible à la place de l'identifiant, pour l'AVR seulement.
    assert.strictEqual(readableDeviceName(hash, 'AVR'), 'Sono');
    assert.strictEqual(readableDeviceName(hash, 'TV'), hash);
    assert.strictEqual(
        readableDeviceName('Téléviseur Salon', 'TV'),
        'Téléviseur Salon',
    );
    console.log('All resolveDevice tests passed');
}

run();
