// Banc de test : deux faux appareils, une horloge et des minuteries à la main.
import type { IrrigationDeviceKey } from '@yui/shared';

type Device = IrrigationDeviceKey;

export function bench() {
    const state: Record<Device, Record<string, unknown>> = {
        pompe: { 1: false, 2: false },
        vannes: { 1: false, 2: false, 3: false, 17: 600, 18: 600, 19: 600 },
    };
    const log: string[] = [];
    const down = new Set<Device>();
    const attempts: Record<Device, number> = { pompe: 0, vannes: 0 };
    const hooks: {
        /** 'drop' : ordre ignoré ; 'lost' : ordre suivi, réponse perdue. */
        set?: (d: Device, dps: number, v: unknown) => 'drop' | 'lost' | void;
        /** Peut lever, ne jamais répondre, ou remplacer la lecture. */
        get?: (d: Device) => Promise<never> | Record<string, unknown> | void;
        sleep?: (ms: number) => void;
    } = {};
    let now = 1_000_000;
    let timers: { at: number; fn: () => Promise<void> }[] = [];
    const deps = {
        open: async (d: Device) => {
            attempts[d]++;
            if (down.has(d)) throw new Error('EHOSTUNREACH');
            return {
                get: async () => (await hooks.get?.(d)) ?? { ...state[d] },
                set: async (dps: number, v: boolean | number) => {
                    log.push(`${d}:${dps}=${v}`);
                    const r = hooks.set?.(d, dps, v);
                    if (r !== 'drop') state[d][dps] = v;
                    if (r === 'lost') throw new Error('timeout');
                    return {};
                },
                close: () => undefined,
            };
        },
        now: () => now,
        sleep: async (ms: number) => {
            hooks.sleep?.(ms);
            now += ms;
        },
        schedule: (fn: () => Promise<void>, ms: number) => {
            const t = { at: now + ms, fn };
            timers.push(t);
            return () => {
                timers = timers.filter((x) => x !== t);
            };
        },
    };
    const advance = async (ms: number) => {
        const end = now + ms;
        for (;;) {
            const next = timers
                .filter((t) => t.at <= end)
                .sort((a, b) => a.at - b.at)[0];
            if (!next) break;
            timers = timers.filter((t) => t !== next);
            now = Math.max(now, next.at);
            await next.fn();
        }
        now = Math.max(now, end);
    };
    return {
        state,
        log,
        down,
        attempts,
        hooks,
        deps,
        advance,
        pending: () => timers,
    };
}
