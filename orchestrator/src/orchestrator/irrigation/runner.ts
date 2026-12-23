// Lance les programmes d'arrosage à l'heure, l'un après l'autre, et prévient
// quand quelque chose a manqué. L'arrêt appartient à mcp-irrigation ; ici on
// surveille seulement qu'il a bien eu lieu.
// L'état sur disque permet de reprendre la file après un redémarrage.
import * as fs from 'fs';
import * as path from 'path';
import {
    IRRIGATION_CHANNELS,
    IRRIGATION_UNCERTAIN,
    dataPath,
    readIrrigationActive,
    readIrrigationConfig,
    type IrrigationOutput,
} from '@yui/shared';
import Logger from '../../logger';
import { logActivity } from '../activityLog';
import { dueRuns, type DueRun } from './due';

export interface IrrigationRunnerDeps {
    callTool: (
        tool: string,
        args?: Record<string, unknown>,
    ) => Promise<{ result: unknown; isError: boolean }>;
    notify: (text: string) => Promise<void>;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
}

interface RunnerState {
    /** Tout départ prévu jusqu'ici est dans la file, fait, ou signalé. */
    lastTick: number;
    pending: DueRun[];
    current: (DueRun & { endsAt: number }) | null;
}

const TICK_MS = 15_000;
const MINUTE = 60_000;
/** Retard rattrapé après une absence ; au-delà, l'arrosage est signalé manqué. */
export const GRACE_MS = 30 * MINUTE;
const LOOKBACK_MS = 24 * 60 * MINUTE;
const START_TRIES = 3;
const START_RETRY_MS = MINUTE;
/** Laisse à mcp-irrigation le temps de confirmer l'arrêt. */
const CLOSE_MARGIN_MS = 10_000;
const CLOSE_TRIES = 5;
const CLOSE_RETRY_MS = 15_000;
/** Retard d'un arrêt au-delà duquel on prévient. */
const LATE_STOP_MS = 90_000;

const verb = (o: IrrigationOutput) =>
    o.role === 'vidange' ? 'vidange' : 'arrosage';

function clock(at: number): string {
    const d = new Date(at);
    return `${String(d.getHours()).padStart(2, '0')}:${String(
        d.getMinutes(),
    ).padStart(2, '0')}`;
}

export class IrrigationRunner {
    private timer: NodeJS.Timeout | null = null;
    private busy = false;
    private stopped = false;
    private readonly warned = new Set<string>();
    private state: RunnerState | null = null;
    private readonly now: () => number;
    private readonly sleep: (ms: number) => Promise<void>;

    constructor(private readonly deps: IrrigationRunnerDeps) {
        this.now = deps.now ?? Date.now;
        this.sleep =
            deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    }

    start(): void {
        if (this.timer) return;
        this.timer = setInterval(() => void this.tick(), TICK_MS);
        this.timer.unref?.();
        void this.tick();
    }

    /** Plus aucun départ ; ceux qui attendent partiront au redémarrage. */
    stop(): void {
        this.stopped = true;
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    async tick(): Promise<void> {
        try {
            await this.collect();
            await this.watchStops();
            if (this.busy) return;
            this.busy = true;
            try {
                await this.drain();
            } finally {
                this.busy = false;
            }
        } catch (e) {
            Logger.error('[irrigation] programme interrompu', e);
        }
    }

    // ── État ─────────────────────────────────────────────────────────────

    private load(): RunnerState {
        const f = dataPath('irrigation-state.json');
        if (fs.existsSync(f)) {
            try {
                const s = JSON.parse(fs.readFileSync(f, 'utf8'));
                if (typeof s.lastTick === 'number')
                    return {
                        lastTick: s.lastTick,
                        pending: Array.isArray(s.pending) ? s.pending : [],
                        current: s.current ?? null,
                    };
            } catch (e) {
                Logger.warn(
                    `[irrigation] état illisible, repris à zéro : ${
                        (e as Error).message
                    }`,
                );
            }
        }
        return { lastTick: this.now(), pending: [], current: null };
    }

    private save(state: RunnerState): void {
        const f = dataPath('irrigation-state.json');
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(`${f}.tmp`, JSON.stringify(state));
        fs.renameSync(`${f}.tmp`, f);
    }

    // ── File ─────────────────────────────────────────────────────────────

    /** Range les nouveaux départs dans la file et signale ceux qui sont perdus. */
    private async collect(): Promise<void> {
        const now = this.now();
        const limit = now - GRACE_MS;
        const missed: DueRun[] = [];
        let state = this.state;
        const loaded = !state;
        if (!state) {
            state = this.state = this.load();
            missed.push(...state.pending.filter((r) => r.at < limit));
            state.pending = state.pending.filter((r) => r.at >= limit);
        }
        const cfg = readIrrigationConfig();
        const from = Math.max(state.lastTick, now - LOOKBACK_MS);
        for (const r of dueRuns(cfg, from, now))
            (r.at < limit ? missed : state.pending).push(r);
        const minute = Math.floor(now / MINUTE);
        const changed = minute !== Math.floor(state.lastTick / MINUTE);
        state.lastTick = now;
        if (loaded || changed) this.save(state);

        const lines = missed.flatMap((r) => {
            const o = cfg.outputs.find((x) => x.id === r.outputId);
            return o ? [`${o.name} (${verb(o)} de ${clock(r.at)})`] : [];
        });
        if (lines.length)
            await this.tell(
                `Yui était arrêtée, ceci n'a pas eu lieu : ${lines.join(
                    ', ',
                )}.`,
            );
    }

    private async drain(): Promise<void> {
        const state = this.state as RunnerState;
        if (state.current) await this.waitClosed(state);
        while (state.pending.length && !this.stopped) {
            const run = state.pending[0];
            const seconds = await this.open(run);
            if (seconds === null && this.stopped) return;
            state.pending.shift();
            if (seconds !== null)
                state.current = {
                    ...run,
                    endsAt: this.now() + seconds * 1000,
                };
            this.save(state);
            if (seconds !== null) await this.waitClosed(state);
        }
    }

    /**
     * Le programme a pu être coupé, modifié, ou arrêté par quelqu'un pendant
     * qu'il attendait : on relit tout juste avant chaque essai.
     */
    private wanted(
        run: DueRun,
    ): { output: IrrigationOutput; seconds: number } | null {
        const output = readIrrigationConfig().outputs.find(
            (x) => x.id === run.outputId,
        );
        const p = output?.programs.find((x) => x.id === run.programId);
        if (this.stopped || !output?.used || !p?.enabled) return null;
        if ((readIrrigationActive().stops[run.outputId] ?? 0) >= run.at) {
            Logger.info(`[irrigation] ${run.outputId} : arrêt demandé, annulé`);
            return null;
        }
        return { output, seconds: p.seconds };
    }

    // ── Ouverture et fermeture ───────────────────────────────────────────

    private async call(
        tool: string,
        args?: Record<string, unknown>,
    ): Promise<{ result: unknown; isError: boolean }> {
        try {
            return await this.deps.callTool(tool, args);
        } catch (e) {
            return { isError: true, result: (e as Error).message };
        }
    }

    /** true = en marche, false = arrêtée, null = état inconnu. */
    private async isActive(id: string): Promise<boolean | null> {
        const { result, isError } = await this.call('irrigation_status');
        if (isError || !Array.isArray(result)) return null;
        const entry = result.find((s) => s?.pump === id);
        return !entry || entry.problem ? null : !!entry.active;
    }

    /** Durée lancée, ou null si rien n'a été ouvert (ou sans certitude). */
    private async open(run: DueRun): Promise<number | null> {
        let name = run.outputId;
        let what = '';
        for (let i = 1; i <= START_TRIES; i++) {
            const w = this.wanted(run);
            if (!w) return null;
            const { output: o, seconds } = w;
            name = o.name;
            what = o.role === 'vidange' ? 'la vidange' : "l'arrosage";
            // La clé rend l'ordre sûr à répéter : mcp-irrigation ne rouvre
            // jamais pour un départ déjà envoyé, même après un redémarrage.
            const { result, isError } = await this.call('irrigation_start', {
                target: run.outputId,
                seconds,
                run: `${run.outputId}/${run.programId}@${run.at}`,
            });
            if (!isError) {
                Logger.info(
                    `[irrigation] ${verb(o)} lancé : ${
                        run.outputId
                    }, ${seconds} s`,
                );
                logActivity(
                    'automation',
                    `${o.name} : ${verb(o)}`,
                    `${seconds} s`,
                );
                return seconds;
            }
            Logger.warn(
                `[irrigation] ${
                    run.outputId
                } essai ${i}/${START_TRIES} : ${String(result)}`,
            );
            if (String(result).includes(IRRIGATION_UNCERTAIN)) {
                // Une vanne a sa minuterie : elle coule peut-être, la suivante
                // attend. La pompe, elle, vient d'être arrêtée par précaution.
                const timed = !!IRRIGATION_CHANNELS.find(
                    (c) => c.id === run.outputId,
                )?.countdownDps;
                await this.tell(
                    timed
                        ? `${name} : Yui n'a pas pu confirmer ${what} de ${clock(
                              run.at,
                          )}, l'appareil ne répond pas. Si la vanne s'est ouverte, sa minuterie doit la fermer au bout de ${seconds} s.`
                        : `${name} : Yui ne sait pas si ${what} de ${clock(
                              run.at,
                          )} a eu lieu, l'appareil ne répond plus. Yui l'arrête par précaution ; vérifie sur place.`,
                );
                return timed ? seconds : null;
            }
            if (i < START_TRIES) await this.sleep(START_RETRY_MS);
        }
        await this.tell(
            `${name} ne répond pas : ${what} de ${clock(
                run.at,
            )} n'a pas eu lieu.`,
        );
        return null;
    }

    /** Attend la fin avant de passer à la suivante, sans jamais la couper. */
    private async waitClosed(state: RunnerState): Promise<void> {
        const cur = state.current as NonNullable<RunnerState['current']>;
        await this.sleep(
            Math.max(0, cur.endsAt - this.now()) + CLOSE_MARGIN_MS,
        );
        for (let i = 1; i < CLOSE_TRIES; i++) {
            if ((await this.isActive(cur.outputId)) === false) break;
            await this.sleep(CLOSE_RETRY_MS);
        }
        state.current = null;
        this.save(state);
    }

    /** Prévient une fois par sortie dont l'arrêt tarde, même lancée à la main. */
    private async watchStops(): Promise<void> {
        for (const [id, endsAt] of Object.entries(
            readIrrigationActive().ends,
        )) {
            const key = `${id}@${endsAt}`;
            if (this.now() - endsAt < LATE_STOP_MS || this.warned.has(key))
                continue;
            this.warned.add(key);
            Logger.error(`[irrigation] arrêt de ${id} non confirmé`);
            const name =
                readIrrigationConfig().outputs.find((o) => o.id === id)?.name ??
                id;
            await this.tell(
                `${name} : arrêt non confirmé, la sortie est peut-être encore ouverte. Yui réessaie, mais vérifie sur place.`,
            );
        }
    }

    private async tell(text: string): Promise<void> {
        try {
            await this.deps.notify(text);
        } catch (e) {
            Logger.error('[irrigation] notification impossible', e);
        }
    }
}
