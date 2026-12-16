import Logger from './logger';
import { DeviceLike, isSono, resolveSpeakerDevice } from './resolveDevice';

/** Où lancer la lecture : appareil Spotify Connect, flux Cast, ou nulle part. */
export type SpeakerTarget<D, C> =
    | { kind: 'connect'; device: D }
    | { kind: 'cast'; cast: C }
    | { kind: 'missing'; devices: D[] };

export interface SpeakerTargetDeps<D, C> {
    getDevices: () => Promise<D[]>;
    findCastDevice: (name: string) => Promise<C | null>;
    sleep?: (ms: number) => Promise<void>;
}

const ATTEMPTS = 3;
// La Sono n'a pas d'autre chemin que Connect : on lui laisse plus de temps
// pour sortir de veille.
const SONO_ATTEMPTS = 6;
const RETRY_MS = 1500;

/**
 * La liste Spotify Connect est paresseuse : une enceinte qui sort de veille
 * peut mettre quelques secondes à y réapparaître, d'où les relectures.
 *
 * La Sono passe TOUJOURS par Spotify Connect. Elle est aussi visible en Cast,
 * mais le flux Cast maison (librespot) ne se pilote pas depuis l'app Spotify :
 * mieux vaut un échec clair qu'une lecture que l'utilisateur ne contrôle pas.
 */
export async function findSpeakerTarget<D extends DeviceLike, C>(
    name: string,
    defaultSpeaker: string,
    deps: SpeakerTargetDeps<D, C>,
): Promise<SpeakerTarget<D, C>> {
    const sleep =
        deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const sono = isSono(name);
    const attempts = sono ? SONO_ATTEMPTS : ATTEMPTS;
    let devices: D[] = [];
    for (let attempt = 0; attempt < attempts; attempt++) {
        if (attempt > 0) await sleep(RETRY_MS);
        devices = await deps.getDevices();
        const device = resolveSpeakerDevice(devices, name, {
            avrFallback: sono || name === defaultSpeaker,
        });
        if (device?.id) return { kind: 'connect', device };
        Logger.warn(
            `Speaker "${name}" absent de Spotify Connect (essai ${
                attempt + 1
            }/${attempts}) — devices: ${
                devices.map((d) => d.name).join(', ') || 'aucun'
            }`,
        );
        // Une enceinte Cast pure (Google Home…) n'apparaîtra JAMAIS dans
        // Connect : basculer sur le chemin streamer sans épuiser les essais.
        if (attempt === 0 && !sono) {
            const cast = await deps.findCastDevice(name).catch(() => null);
            if (cast) return { kind: 'cast', cast };
        }
    }
    return { kind: 'missing', devices };
}
