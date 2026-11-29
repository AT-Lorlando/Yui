// Écriture de la vue unifiée dans l'agenda Google « Unifié » : un run liste les
// événements étiquetés `yuiUnified` de cet agenda sur l'horizon, calcule le
// plan (planUnified) et l'applique (retraits, mises à jour, créations).
// Runs sérialisés ; une demande pendant un run en programme exactement un de
// plus. Au démarrage (+30 s), toutes les heures (une retouche à la main est
// réécrite même si rien d'autre ne bouge) et à chaque changement de la vue.
// Désactivé (`unified.enabled` false, le défaut — seule la prod écrit) ou sans
// agenda : aucun appel d'outil.

import * as fs from 'fs';
import * as path from 'path';
import { dataPath } from '@yui/shared';
import Logger from '../../logger';
import type { CallTool } from '../agendaSecretary';
import { instanceId as defaultInstanceId } from '../calendarRules/instance';
import { isAlreadyGone, timedRange } from '../calendarRules/sync';
import { addDays, localYmd } from '../schedule/dayPlan';
import {
    planUnified,
    sourcesTag,
    UNIFIED_HORIZON_DAYS,
    UnifiedDesired,
    UnifiedPlan,
    UnifiedTaggedEvent,
} from './unified';

export interface UnifiedSyncStatus {
    at: string | null;
    ok: boolean;
    created: number;
    updated: number;
    removed: number;
    error?: string;
}

const FIRST_RUN_DELAY_MS = 30_000;
const EVERY_MS = 60 * 60_000;
const TAG = '[calendar-unified]';

function statusFile(): string {
    return dataPath('calendar-unified-sync.json');
}

function readStatus(): UnifiedSyncStatus {
    const empty: UnifiedSyncStatus = {
        at: null,
        ok: false,
        created: 0,
        updated: 0,
        removed: 0,
    };
    try {
        const f = statusFile();
        if (!fs.existsSync(f)) return empty;
        return { ...empty, ...JSON.parse(fs.readFileSync(f, 'utf8')) };
    } catch {
        return empty;
    }
}

function writeStatus(s: UnifiedSyncStatus): void {
    try {
        const f = statusFile();
        fs.mkdirSync(path.dirname(f), { recursive: true });
        const tmp = `${f}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
        fs.renameSync(tmp, f);
    } catch (e) {
        Logger.warn(`${TAG} statut non écrit : ${(e as Error).message}`);
    }
}

const strOrNull = (v: unknown) =>
    v === undefined || v === null || typeof v === 'string';
const numOrNull = (v: unknown) =>
    v === undefined || v === null || typeof v === 'number';

function isUnifiedTagged(v: unknown): v is UnifiedTaggedEvent {
    const e = v as UnifiedTaggedEvent;
    return (
        !!e &&
        typeof e.id === 'string' &&
        typeof e.calendarId === 'string' &&
        typeof e.title === 'string' &&
        typeof e.date === 'string' &&
        typeof e.allDay === 'boolean' &&
        typeof e.yuiUnified === 'string' &&
        strOrNull(e.endDate) &&
        strOrNull(e.start) &&
        numOrNull(e.durationMin) &&
        strOrNull(e.location) &&
        strOrNull(e.description) &&
        strOrNull(e.yuiInstance) &&
        (e.yuiSources === undefined ||
            e.yuiSources === null ||
            (Array.isArray(e.yuiSources) &&
                e.yuiSources.every((x) => typeof x === 'string')))
    );
}

function timing(w: UnifiedDesired): Record<string, string> {
    if (w.allDay)
        return {
            startDate: w.date,
            endDate: addDays(w.endDate ?? w.date, 1),
        };
    const [s, e] = timedRange(w.date, w.start ?? '09:00', w.durationMin ?? 0);
    return { startDateTime: s, endDateTime: e };
}

export class UnifiedWriter {
    private readonly callTool: CallTool;
    private readonly now: () => Date;
    private readonly instanceId: () => string;
    private readonly config: () => {
        enabled: boolean;
        calendarId: string | null;
    };
    /** `frozen` : sources en échec ou jamais lues (leurs événements restent). */
    private readonly desired: () => {
        events: UnifiedDesired[];
        frozen: string[];
    };
    private chain: Promise<unknown> = Promise.resolve();
    private inFlight = 0;
    private dirty = false;
    private last: UnifiedSyncStatus;
    private timer: NodeJS.Timeout | null = null;

    constructor(deps: {
        callTool: CallTool;
        now?: () => Date;
        instanceId?: () => string;
        config: () => { enabled: boolean; calendarId: string | null };
        desired: () => { events: UnifiedDesired[]; frozen: string[] };
    }) {
        this.callTool = deps.callTool;
        this.now = deps.now ?? (() => new Date());
        this.instanceId = deps.instanceId ?? defaultInstanceId;
        this.config = deps.config;
        this.desired = deps.desired;
        this.last = readStatus();
    }

    start(): void {
        this.stop();
        this.arm(FIRST_RUN_DELAY_MS);
    }

    stop(): void {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
    }

    private arm(ms: number): void {
        this.timer = setTimeout(() => {
            this.timer = null;
            this.request();
            this.arm(EVERY_MS);
        }, ms);
        this.timer.unref?.();
    }

    request(): void {
        if (this.inFlight > 0) {
            this.dirty = true;
            return;
        }
        this.runOnce().catch((e) =>
            Logger.warn(`${TAG} sync en échec : ${String(e)}`),
        );
    }

    status(): UnifiedSyncStatus {
        return { ...this.last };
    }

    runOnce(): Promise<UnifiedSyncStatus> {
        this.inFlight++;
        const run = this.chain.then(() => this.doRun());
        this.chain = run.catch(() => undefined);
        return run.finally(() => {
            this.inFlight--;
            if (this.inFlight === 0 && this.dirty) {
                this.dirty = false;
                this.runOnce().catch((e) =>
                    Logger.warn(`${TAG} sync en échec : ${String(e)}`),
                );
            }
        });
    }

    private async doRun(): Promise<UnifiedSyncStatus> {
        const now = this.now();
        const today = localYmd(now);
        const st: UnifiedSyncStatus = {
            at: now.toISOString(),
            ok: true,
            created: 0,
            updated: 0,
            removed: 0,
        };
        const finish = (): UnifiedSyncStatus => {
            this.last = st;
            writeStatus(st);
            return { ...st };
        };
        const abort = (msg: string): UnifiedSyncStatus => {
            st.ok = false;
            st.error = msg;
            Logger.warn(`${TAG} ${msg}`);
            return finish();
        };

        let enabled = false;
        let calendarId: string | null = null;
        try {
            const cfg = this.config();
            enabled = cfg.enabled === true;
            calendarId = cfg.calendarId || null;
        } catch {
            enabled = false;
        }
        if (!enabled || !calendarId) {
            // Pas de journal : c'est l'état normal du dev, une fois par heure.
            st.ok = false;
            st.error = 'désactivé';
            return finish();
        }

        let me: string;
        try {
            me = this.instanceId();
        } catch (e) {
            return abort(
                `Identifiant d'instance illisible : ${(e as Error).message}`,
            );
        }

        let existing: UnifiedTaggedEvent[];
        try {
            const res = (await this.callTool('list_tagged_events', {
                tag: 'yuiUnified',
                calendarId,
                startDate: today,
                endDate: addDays(today, UNIFIED_HORIZON_DAYS),
            })) as { events?: unknown };
            if (!res || typeof res !== 'object' || !Array.isArray(res.events))
                throw new Error('réponse de list_tagged_events invalide');
            if (!res.events.every(isUnifiedTagged))
                throw new Error('événement étiqueté invalide');
            existing = res.events as UnifiedTaggedEvent[];
        } catch (e) {
            // Listing partiel ou en panne : on n'écrit RIEN (ni doublon ni retrait).
            return abort(
                `Lecture de « Unifié » impossible : ${(e as Error).message}`,
            );
        }

        let plan: UnifiedPlan;
        try {
            const d = this.desired();
            plan = planUnified(d.events, existing, now, {
                instance: me,
                // Source en échec ou jamais lue : ses événements manquent
                // peut-être seulement, ce n'est pas une raison de les retirer.
                // Les autres sources gardent leurs retraits.
                frozen: d.frozen,
            });
        } catch (e) {
            return abort(
                `Vue unifiée inexploitable : ${
                    (e as Error)?.message ?? String(e)
                }`,
            );
        }

        const fail = (what: string, e: unknown) => {
            const msg = `${what} : ${(e as Error)?.message ?? String(e)}`;
            Logger.warn(`${TAG} ${msg}`);
            st.ok = false;
            if (!st.error) st.error = msg;
        };

        for (const ev of plan.remove) {
            try {
                await this.callTool('delete_event', {
                    calendarId,
                    eventId: ev.id,
                });
                st.removed++;
            } catch (e) {
                if (isAlreadyGone(e)) {
                    st.removed++;
                    continue;
                }
                fail(`Suppression de « ${ev.title} » (${ev.date})`, e);
            }
        }
        for (const { event, want } of plan.update) {
            try {
                await this.callTool('update_event', {
                    calendarId,
                    eventId: event.id,
                    title: want.title,
                    ...timing(want),
                    location: want.location ?? '',
                    description: want.description,
                    privateProperties: {
                        yuiSources: sourcesTag(want.sourceIds)!,
                    },
                });
                st.updated++;
            } catch (e) {
                fail(`Mise à jour de « ${want.title} » (${want.date})`, e);
            }
        }
        for (const want of plan.create) {
            try {
                const args: Record<string, unknown> = {
                    calendarId,
                    title: want.title,
                    ...timing(want),
                    description: want.description,
                    privateProperties: {
                        yuiUnified: want.key,
                        yuiInstance: me,
                        yuiSources: sourcesTag(want.sourceIds)!,
                    },
                };
                if (want.location) args.location = want.location;
                await this.callTool('create_event', args);
                st.created++;
            } catch (e) {
                fail(`Création de « ${want.title} » (${want.date})`, e);
            }
        }

        if (st.created || st.updated || st.removed || !st.ok)
            Logger.info(
                `${TAG} sync : +${st.created} ~${st.updated} -${st.removed}${
                    st.error ? ` (erreur : ${st.error})` : ''
                }`,
            );
        return finish();
    }
}

let current: UnifiedWriter | null = null;

export function setUnifiedWriter(w: UnifiedWriter | null): void {
    current = w;
}

export function getUnifiedWriter(): UnifiedWriter | null {
    return current;
}
