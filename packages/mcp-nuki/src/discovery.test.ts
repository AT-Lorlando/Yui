import assert from 'assert';
import { EntityStore } from '@yui/shared';
import type { DoorEntity } from '@yui/shared';
import {
    createDoorReader,
    isStale,
    toEntity,
    DOOR_RETRY_MS,
    DOOR_STATE_MAX_AGE_MS,
    DOOR_STATE_TTL_MS,
} from './discovery';

const lock = (stateName: string) => ({
    nukiId: 42,
    name: 'Porte',
    deviceType: 4,
    lastKnownState: {
        stateName,
        batteryCritical: false,
        doorsensorStateName: 'door closed',
    },
});

/** Bridge factice : `up` et `state` pilotés par le test, appels comptés. */
function fakeBridge() {
    const bridge = {
        up: true,
        state: 'locked',
        calls: 0,
        async getAllLocks() {
            bridge.calls++;
            if (!bridge.up) throw new Error('Bridge Nuki injoignable');
            return [lock(bridge.state)];
        },
    };
    return bridge;
}

async function run(): Promise<void> {
    const e = toEntity(lock('unlocked'), '2026-11-25T10:00:00.000Z');
    assert.strictEqual(e.id, 42);
    assert.strictEqual(e.state.stateName, 'unlocked');
    assert.strictEqual(e.state.doorState, 'door closed');
    assert.strictEqual(
        toEntity({ nukiId: 1, name: 'X' }, 'now').state.stateName,
        'unknown',
    );

    assert.ok(isStale(0, 10_000));
    assert.ok(!isStale(10_000, 10_000 + DOOR_STATE_TTL_MS - 1));
    assert.ok(isStale(10_000, 10_000 + DOOR_STATE_TTL_MS));

    // Bridge absent au démarrage : erreur franche, pas de liste vide, et pas
    // de nouvel appel réseau avant DOOR_RETRY_MS.
    {
        let now = 1_000_000;
        const bridge = fakeBridge();
        bridge.up = false;
        const store = new EntityStore<DoorEntity>('test-nuki');
        const reader = createDoorReader(bridge, store, () => now);

        await assert.rejects(() => reader.read(), /injoignable/);
        await assert.rejects(() => reader.read(), /injoignable/);
        assert.strictEqual(bridge.calls, 1, 'un seul appel pendant la pause');

        // Le bridge revient : raccroché sans redémarrage.
        bridge.up = true;
        now += DOOR_RETRY_MS;
        const doors = await reader.read();
        assert.strictEqual(doors.length, 1);
        assert.strictEqual(doors[0]!.state.stateName, 'locked');
    }

    // Coupure courte : dernier état connu servi ; longue : erreur.
    {
        let now = 1_000_000;
        const bridge = fakeBridge();
        const store = new EntityStore<DoorEntity>('test-nuki');
        const reader = createDoorReader(bridge, store, () => now);
        await reader.read();

        bridge.up = false;
        now += DOOR_STATE_TTL_MS;
        assert.strictEqual((await reader.read())[0]!.state.stateName, 'locked');
        now += DOOR_STATE_MAX_AGE_MS;
        await assert.rejects(() => reader.read(), /injoignable/);
    }

    // Lectures simultanées → un seul appel ; état relu après le TTL.
    {
        let now = 1_000_000;
        const bridge = fakeBridge();
        const store = new EntityStore<DoorEntity>('test-nuki');
        const reader = createDoorReader(bridge, store, () => now);
        await Promise.all([reader.read(), reader.read()]);
        assert.strictEqual(bridge.calls, 1);
        bridge.state = 'unlocked';
        assert.strictEqual((await reader.read())[0]!.state.stateName, 'locked');
        now += DOOR_STATE_TTL_MS;
        assert.strictEqual(
            (await reader.read())[0]!.state.stateName,
            'unlocked',
        );
        // `force` ignore le TTL (refresh_doors).
        bridge.state = 'locked';
        assert.strictEqual(
            (await reader.read({ force: true }))[0]!.state.stateName,
            'locked',
        );
    }

    console.log('discovery.test.ts ok');
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});
