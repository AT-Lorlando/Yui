export interface DeviceLike {
    id?: string | null;
    name?: string | null;
    type?: string | null;
    is_active?: boolean;
}

/** Nom de la WiiM Ultra du salon, tel que l'utilisateur l'appelle. */
export const SONO_NAME = 'Sono';

/**
 * La Sono sous tous les noms qu'elle a portés (« Sono », « WiiM Ultra-65B6 »,
 * « WiiM »…) : les prompts et les scènes gardent parfois un ancien nom.
 */
export function isSono(name: string): boolean {
    return /\b(sono|wiim)\b/i.test(name);
}

/** Spotify donne à la WiiM son identifiant pour nom : afficher « Sono ». */
export function readableDeviceName(
    name: string,
    type: string | null | undefined,
): string {
    return type === 'AVR' && /^[0-9a-f]{16,}$/i.test(name) ? SONO_NAME : name;
}

/** Parmi des appareils de même nom : celui qui joue, sinon le Cast. */
function preferred<T extends DeviceLike>(devices: T[]): T | undefined {
    return (
        devices.find((d) => d.is_active) ??
        devices.find((d) => d.type === 'CastAudio') ??
        devices[0]
    );
}

/**
 * La Sono a deux appareils chez Spotify : Cast (celui de l'app du téléphone)
 * et Connect. À l'affichage, il n'y a qu'une Sono.
 */
export function mergeSono<T extends DeviceLike>(devices: T[]): T[] {
    const twins = devices.filter((d) => d.name === SONO_NAME);
    const kept = preferred(twins);
    return devices.filter((d) => d === kept || !twins.includes(d));
}

/**
 * Résout un nom de haut-parleur vers un device Spotify Connect
 * (identifiant ou nom exact → partiel → AVR unique si `avrFallback`).
 *
 * Le repli AVR existe pour la WiiM, qui s'annonce parfois sous un nom hashé
 * dans Connect — mais il ne doit jouer QUE pour l'enceinte par défaut :
 * appliqué à n'importe quel nom, il capturait « Google Home » et la musique
 * partait sur la Sono au lieu de la chambre (et le réveil Cast ne courait
 * jamais, puisque la résolution « réussissait »).
 */
export function resolveSpeakerDevice<T extends DeviceLike>(
    devices: T[],
    speakerName: string,
    opts: { avrFallback?: boolean } = {},
): T | undefined {
    const lower = speakerName.toLowerCase();
    return (
        devices.find((d) => d.id === speakerName) ??
        preferred(devices.filter((d) => d.name?.toLowerCase() === lower)) ??
        devices.find((d) => d.name?.toLowerCase().includes(lower)) ??
        (() => {
            if (!opts.avrFallback) return undefined;
            const avrs = devices.filter((d) => d.type === 'AVR');
            return avrs.length === 1 ? avrs[0] : undefined;
        })()
    );
}
