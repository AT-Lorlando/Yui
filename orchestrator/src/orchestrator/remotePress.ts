/**
 * Dernier geste physique vu sur une télécommande, pour que l'app allume la
 * touche pressée sur le schéma. En mémoire seulement : sert à reconnaître une
 * télécommande en main, pas d'historique (le journal d'activité s'en charge).
 */

export type PressKind = 'press' | 'long' | 'turn';

export interface LastPress {
    /** Croît à chaque geste : deux appuis sur la même touche restent distincts. */
    seq: number;
    device: string;
    control: number | 'dial';
    kind: PressKind;
    /** Âge calculé ici, l'horloge du téléphone n'est pas fiable. */
    ageMs: number;
}

/** Pur : événement de bouton Hue → geste à signaler, null sinon. */
export function pressFromButtonEvent(event: string): PressKind | null {
    if (event === 'initial_press') return 'press';
    if (event === 'long_press') return 'long';
    return null;
}

export function createPressTracker(now: () => number = Date.now) {
    let seq = 0;
    let current: (Omit<LastPress, 'ageMs'> & { at: number }) | null = null;
    return {
        record(device: string, control: number | 'dial', kind: PressKind) {
            current = { seq: ++seq, device, control, kind, at: now() };
        },
        last(): LastPress | null {
            if (!current) return null;
            const { at, ...press } = current;
            return { ...press, ageMs: now() - at };
        },
    };
}
