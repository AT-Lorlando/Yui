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
    /** Ouvre Spotify en Cast sur la Sono, rend son identifiant d'appareil. */
    wakeSono?: () => Promise<string | null>;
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
 * La Sono passe par l'appareil Cast de Spotify, celui que l'app du téléphone
 * connaît ; à défaut par son appareil Connect. Jamais par le flux Cast maison
 * (librespot), que l'app Spotify ne sait pas piloter : mieux vaut un échec
 * clair qu'une lecture que l'utilisateur ne contrôle pas.
 */
export async function findSpeakerTarget<D extends DeviceLike, C>(
    name: string,
    defaultSpeaker: string,
    deps: SpeakerTargetDeps<D, C>,
): Promise<SpeakerTarget<D, C>> {
    const sleep =
        deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const sono = isSono(name);
    if (sono && deps.wakeSono) {
        const device = await openSonoCast(
            deps.getDevices,
            deps.wakeSono,
            sleep,
        );
        if (device) return { kind: 'connect', device };
    }
    const attempts = sono ? SONO_ATTEMPTS : ATTEMPTS;
    let devices: D[] = [];
    for (let attempt = 0; attempt < attempts; attempt++) {
        if (attempt > 0) await sleep(RETRY_MS);
        devices = await deps.getDevices();
        const opts = { avrFallback: sono || name === defaultSpeaker };
        // Ouverture en Cast échouée : l'appareil Cast encore listé est sans
        // doute éteint, l'appareil Connect passe devant.
        const device =
            (sono &&
                resolveSpeakerDevice(
                    devices.filter((d) => d.type !== 'CastAudio'),
                    name,
                    opts,
                )) ||
            resolveSpeakerDevice(devices, name, opts);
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

async function openSonoCast<D extends DeviceLike>(
    getDevices: () => Promise<D[]>,
    wake: () => Promise<string | null>,
    sleep: (ms: number) => Promise<unknown>,
): Promise<D | null> {
    // Inactive, elle est rouverte même si Spotify la liste encore : la liste
    // survit à la fermeture du récepteur.
    const active = (await getDevices()).find(
        (d) => d.is_active && d.type === 'CastAudio' && isSono(d.name ?? ''),
    );
    if (active) return active;

    try {
        const id = await wake();
        if (!id) return null;
        for (let attempt = 0; attempt < SONO_ATTEMPTS; attempt++) {
            if (attempt > 0) await sleep(RETRY_MS);
            const device = (await getDevices()).find((d) => d.id === id);
            if (device) return device;
        }
        Logger.warn('Sono ouverte en Cast, mais absente de la liste Spotify');
    } catch (err) {
        Logger.warn(
            `Sono injoignable en Cast, repli sur Spotify Connect : ${
                err instanceof Error ? err.message : err
            }`,
        );
    }
    return null;
}
