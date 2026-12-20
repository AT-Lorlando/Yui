// Suivi des sorties d'arrosage en marche, gardé sur disque pour survivre à un
// redémarrage. Écrit par mcp-irrigation seul ; l'orchestrateur le lit.
import * as fs from 'fs';
import * as path from 'path';
import { dataPath } from './dataPaths';
import Logger from './logger';

export interface IrrigationActive {
    /** Sorties ouvertes dont l'arrêt n'est pas confirmé → heure de fin (epoch ms). */
    ends: Record<string, number>;
    /** Dernier départ programmé envoyé à chaque sortie : il n'est jamais refait. */
    runs: Record<string, { key: string; confirmed: boolean }>;
    /** Dernier arrêt demandé par quelqu'un : annule les départs en attente. */
    stops: Record<string, number>;
}

/**
 * Début du message rendu quand l'ordre d'ouverture est parti sans qu'on sache
 * s'il a été suivi : il ne faut alors pas recommencer.
 */
export const IRRIGATION_UNCERTAIN = 'ouverture incertaine';

const file = () => dataPath('irrigation-active.json');

export function readIrrigationActive(): IrrigationActive {
    let raw: Partial<IrrigationActive> = {};
    try {
        raw = JSON.parse(fs.readFileSync(file(), 'utf8')) ?? {};
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
            Logger.error(
                `[irrigation] suivi des sorties illisible : ${
                    (e as Error).message
                }`,
            );
    }
    return {
        ends: raw.ends ?? {},
        runs: raw.runs ?? {},
        stops: raw.stops ?? {},
    };
}

export function updateIrrigationActive(
    edit: (active: IrrigationActive) => void,
): void {
    const active = readIrrigationActive();
    edit(active);
    const f = file();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(`${f}.tmp`, JSON.stringify(active));
    fs.renameSync(`${f}.tmp`, f);
}
