import type { EntityStore, DoorEntity } from '@yui/shared';
import Logger from './logger';

/** Ce que la lecture demande au bridge (faux dans les tests). */
export interface DoorSource {
    getAllLocks(): Promise<any[]>;
}

/** Pur : une entrée de `/list` du bridge → entité porte. */
export function toEntity(lock: any, now: string): DoorEntity {
    return {
        type: 'door' as const,
        id: lock.nukiId,
        name: lock.name,
        lastDiscovered: now,
        deviceType: lock.deviceType ?? 0,
        state: {
            stateName: lock.lastKnownState?.stateName ?? 'unknown',
            batteryCritical: lock.lastKnownState?.batteryCritical ?? false,
            doorState: lock.lastKnownState?.doorsensorStateName,
        },
    };
}

// Le bridge tient `lastKnownState` à jour (la serrure lui pousse chaque
// changement : clé, bouton, app Nuki) : on le relit au plus une fois par
// `DOOR_STATE_TTL_MS`.
export const DOOR_STATE_TTL_MS = 4_000;
/** Bridge muet : pause avant le prochain essai (chaque essai peut durer 10 s). */
export const DOOR_RETRY_MS = 15_000;
/** Au-delà, un état non confirmé n'est plus servi : mieux vaut « inconnu »
 *  qu'une porte annoncée verrouillée à tort. */
export const DOOR_STATE_MAX_AGE_MS = 120_000;

/** Pur : faut-il relire le bridge ? */
export function isStale(
    last: number,
    now: number,
    ttl = DOOR_STATE_TTL_MS,
): boolean {
    return now - last >= ttl;
}

export interface DoorReader {
    /** Portes à jour ; lève si le bridge est muet et l'état connu trop vieux. */
    read(opts?: { force?: boolean }): Promise<DoorEntity[]>;
}

/**
 * Lecture des portes tolérante aux absences du bridge : il peut manquer au
 * démarrage ou disparaître, chaque lecture retente et s'y raccroche d'elle-même.
 */
export function createDoorReader(
    source: DoorSource,
    store: EntityStore<DoorEntity>,
    now: () => number = Date.now,
): DoorReader {
    let lastOk = -Infinity;
    let lastFailure = -Infinity;
    let lastError: Error | null = null;
    let inFlight: Promise<void> | null = null;

    async function fetchDoors(): Promise<void> {
        try {
            const locks = await source.getAllLocks();
            const at = new Date(now()).toISOString();
            const known = store.getAll().length;
            store.setAll(locks.map((lock) => toEntity(lock, at)));
            if (store.getAll().length !== known) store.saveSnapshot();
            if (lastError) Logger.info('[nuki] bridge de nouveau joignable');
            lastOk = now();
            lastError = null;
        } catch (e) {
            const error = e instanceof Error ? e : new Error(String(e));
            if (!lastError) Logger.warn(`[nuki] ${error.message}`);
            lastFailure = now();
            lastError = error;
        }
    }

    return {
        async read({ force = false } = {}) {
            const due =
                force ||
                (isStale(lastOk, now()) &&
                    (!lastError || isStale(lastFailure, now(), DOOR_RETRY_MS)));
            if (due) {
                inFlight ??= fetchDoors().finally(() => {
                    inFlight = null;
                });
                await inFlight;
            }
            if (
                lastError &&
                (force || isStale(lastOk, now(), DOOR_STATE_MAX_AGE_MS))
            )
                throw lastError;
            return store.getAll();
        },
    };
}
