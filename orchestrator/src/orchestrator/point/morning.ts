// Le point du matin : une fois par jour, en silence.

import { localYmd } from '../schedule/dayPlan';

/** Réveil du jour (`WakeupRunner.todayWake`). */
export type Wake = { at: number; afterMin: number } | null;

const DEFAULT_HOUR = 9;

/** Dû après le réveil et son délai, à 9 h sans réveil ; serveur arrêté à cette
 *  heure, il part au démarrage. */
export function morningDue(input: {
    now: Date;
    /** Jour du dernier point du matin. */
    last: string | null;
    wake: Wake;
}): boolean {
    const { now, last, wake } = input;
    if (last === localYmd(now)) return false;
    const due = wake
        ? wake.at + wake.afterMin * 60_000
        : new Date(now).setHours(DEFAULT_HOUR, 0, 0, 0);
    return now.getTime() >= due;
}
