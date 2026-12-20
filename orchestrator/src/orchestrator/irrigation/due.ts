// Programmes d'arrosage : quels départs tombent dans une fenêtre de temps.
import type { IrrigationConfig } from '@yui/shared';

export interface DueRun {
    outputId: string;
    programId: string;
    /** Heure prévue (epoch ms). */
    at: number;
    seconds: number;
}

const MINUTE = 60_000;

/** Départs prévus dans ]fromMs, toMs], dans l'ordre du temps puis des sorties. */
export function dueRuns(
    cfg: IrrigationConfig,
    fromMs: number,
    toMs: number,
): DueRun[] {
    const programs = cfg.outputs
        .filter((o) => o.used)
        .flatMap((o) =>
            o.programs.filter((p) => p.enabled).map((p) => ({ o, p })),
        );
    if (!programs.length) return [];
    const out: DueRun[] = [];
    const first = (Math.floor(fromMs / MINUTE) + 1) * MINUTE;
    for (let at = first; at <= toMs; at += MINUTE) {
        const d = new Date(at);
        const time = `${String(d.getHours()).padStart(2, '0')}:${String(
            d.getMinutes(),
        ).padStart(2, '0')}`;
        for (const { o, p } of programs)
            if (p.time === time && p.days.includes(d.getDay()))
                out.push({
                    outputId: o.id,
                    programId: p.id,
                    at,
                    seconds: p.seconds,
                });
    }
    return out;
}

export function hasActivePrograms(cfg: IrrigationConfig): boolean {
    return cfg.outputs.some((o) => o.used && o.programs.some((p) => p.enabled));
}
