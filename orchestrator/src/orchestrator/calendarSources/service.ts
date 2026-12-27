// Service des sources d'agenda : lit les agendas Google (toutes les 5 min) et
// les flux ICS (toutes les 15 min), une source à la fois, garde le dernier bon
// instantané de chacune (cache persisté), et reconstruit la vue unifiée.
//
// Garanties (anti-buts de la spec) :
// - une lecture en échec GARDE l'instantané (événements gelés, jamais vidés) ;
// - un flux qui revient vide après un instantané non vide n'est accepté qu'à
//   la deuxième lecture vide consécutive (lien expiré ≠ agenda vidé) ;
// - l'agenda « Unifié » n'est jamais lu ;
// - une URL ICS n'est jamais journalisée ni écrite dans le cache.

import { createHash } from 'crypto';
import Logger from '../../logger';
import type { AgendaEvent, CallTool } from '../agendaSecretary';
import {
    instanceId as defaultInstanceId,
    legacyInstanceIds,
} from '../calendarRules/instance';
import { addDays, localYmd } from '../schedule/dayPlan';
import {
    readCache,
    SourceSnapshot,
    sourceFingerprint,
    writeCache,
} from './cache';
import { fetchIcs } from './fetchIcs';
import { googleOccurrences, parseGoogleCalendars } from './google';
import { parseIcs } from './ics';
import type { UnifiedEvent } from './merge';
import {
    CalendarSource,
    GoogleCalendarInfo,
    maskUrl,
    SourcesConfig,
} from './model';
import type { SourceOccurrence } from './occurrence';
import type { UnifiedAgendaProvider } from './registry';
import {
    mutateSourcesConfig,
    readSourcesConfig,
    SourcesFileError,
} from './store';
import { buildView, isUnifiedSource, unifiedToAgendaEvent } from './view';

/** Horizon de lecture et d'écriture : aujourd'hui → +92 j (comme les règles). */
export const HORIZON_DAYS = 92;
const TICK_MS = 60_000;
const GOOGLE_EVERY_MS = 5 * 60_000;
const ICS_EVERY_MS = 15 * 60_000;
const GOOGLE_LIST_EVERY_MS = 5 * 60_000;
const STALE_MS = 7 * 86_400_000;
/** Mémo d'une lecture Google de fenêtre passée (va-et-vient de l'app). */
const WINDOW_MEMO_MS = 2 * 60_000;
const WINDOW_MEMO_MAX = 32;
const MAX_ERROR_CHARS = 200;
/** Erreur affichée pendant qu'un flux vide attend confirmation. */
const EMPTY_KEPT_ERROR = 'flux vide, instantané gardé';

/** Ni fichier écrit ni liste Google connue : une modification gèlerait un semis vide. */
export class SourcesNotReadyError extends Error {
    constructor() {
        super('Agendas Google pas encore lus : réessaie dans un instant');
        this.name = 'SourcesNotReadyError';
    }
}

export interface SourceStatus {
    lastOkAt: string | null;
    lastAttemptAt: string | null;
    count: number;
    error: string | null;
    stale: boolean;
}

const EMPTY_CONFIG: SourcesConfig = {
    sources: [],
    renames: [],
    unmerge: [],
    unified: { enabled: false, calendarId: null },
};

function sha1(s: string): string {
    return createHash('sha1').update(s).digest('hex');
}

export class CalendarSourcesService implements UnifiedAgendaProvider {
    private readonly callTool: CallTool;
    private readonly now: () => Date;
    private readonly fetchImpl: typeof fetch | undefined;
    private readonly instanceIdFn: () => string | null;
    private readonly legacyIdsFn: () => string[];

    private cfg: SourcesConfig = EMPTY_CONFIG;
    /** Config connue : fichier écrit, ou semis calculé sur une vraie liste Google. */
    private cfgKnown = false;
    private cfgWritten = false;
    private google: GoogleCalendarInfo[] | null = null;
    private googleListAt = 0;

    private snaps: Record<string, SourceSnapshot> = {};
    /** Texte brut du dernier flux ICS lu, en mémoire seulement. */
    private raw = new Map<string, { fingerprint: string; text: string }>();
    /** Dernière tentative de lecture (ms), en mémoire : tout est relu au démarrage. */
    private lastTry = new Map<string, number>();

    private hadCache = false;
    private readyFlag = false;
    private version = 0;
    private memo = new Map<string, UnifiedEvent[]>();
    /** Lectures Google des fenêtres hors horizon (passé), courte durée. */
    private windowMemo = new Map<
        string,
        { at: number; promise: Promise<SourceOccurrence[]> }
    >();
    private viewHash: string | null = null;
    private listeners: Array<() => void> = [];

    private chain: Promise<unknown> = Promise.resolve();
    private ticking = false;
    private timer: NodeJS.Timeout | null = null;
    private started = false;

    constructor(deps: {
        callTool: CallTool;
        now?: () => Date;
        fetch?: typeof fetch;
        instanceId?: () => string | null;
        legacyIds?: () => string[];
    }) {
        this.legacyIdsFn = deps.legacyIds ?? legacyInstanceIds;
        this.callTool = deps.callTool;
        this.now = deps.now ?? (() => new Date());
        this.fetchImpl = deps.fetch;
        this.instanceIdFn =
            deps.instanceId ??
            (() => {
                try {
                    return defaultInstanceId();
                } catch (e) {
                    Logger.warn(
                        `[calendar-sources] identifiant d'instance illisible : ${
                            (e as Error).message
                        }`,
                    );
                    return null;
                }
            });
    }

    // ── Cycle de vie ─────────────────────────────────────────────────────────

    /** Restaure le cache, lit tout de suite, puis un tick par minute. */
    start(): void {
        this.stop();
        this.started = true;
        const cache = readCache();
        this.hadCache = cache !== null;
        this.snaps = cache ?? {};
        this.loadConfig();
        if (this.cfgKnown) {
            this.reconcileSnapshots();
            if (this.hadCache) this.readyFlag = true;
        }
        this.rebuild(false);
        this.enqueueTick();
        this.timer = setInterval(() => this.enqueueTick(), TICK_MS);
        this.timer.unref?.();
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        this.started = false;
    }

    /** Promesse résolue quand le travail en file est fini (tests). */
    async idle(): Promise<void> {
        let c: Promise<unknown>;
        do {
            c = this.chain;
            await c.catch(() => undefined);
        } while (c !== this.chain);
    }

    private enqueue<T>(fn: () => Promise<T>): Promise<T> {
        const p = this.chain.then(fn);
        this.chain = p.catch(() => undefined);
        return p;
    }

    private enqueueTick(): void {
        if (this.ticking) return;
        this.ticking = true;
        this.enqueue(() => this.tick())
            .catch((e) =>
                Logger.warn(
                    `[calendar-sources] tick en échec : ${
                        (e as Error)?.message ?? String(e)
                    }`,
                ),
            )
            .finally(() => {
                this.ticking = false;
            });
    }

    // ── Lecture ───────────────────────────────────────────────────────────────

    private async tick(): Promise<void> {
        const nowMs = this.now().getTime();
        if (!this.google || nowMs - this.googleListAt >= GOOGLE_LIST_EVERY_MS)
            await this.refreshGoogleList();
        this.loadConfig();
        if (!this.cfgKnown) return; // ni fichier ni liste Google : on attend
        if (this.reconcileSnapshots()) this.persist();
        if (this.hadCache) this.readyFlag = true;
        for (const s of this.readable()) {
            const last = this.lastTry.get(s.id);
            const every = s.kind === 'google' ? GOOGLE_EVERY_MS : ICS_EVERY_MS;
            if (last !== undefined && this.now().getTime() - last < every)
                continue;
            await this.readSource(s.id);
        }
        this.updateReady();
        this.rebuild();
    }

    /**
     * Sans cache, la vue n'est prête qu'une fois CHAQUE source lisible lue avec
     * succès au moins une fois : une première lecture en échec ne compte pas
     * (sinon les consommateurs basculeraient sur une vue vide ou partielle).
     */
    private updateReady(): void {
        if (this.readyFlag || !this.cfgKnown) return;
        if (
            this.hadCache ||
            this.readable().every((s) => !!this.snaps[s.id]?.lastOkAt)
        )
            this.readyFlag = true;
    }

    private async refreshGoogleList(): Promise<void> {
        this.googleListAt = this.now().getTime();
        try {
            this.google = parseGoogleCalendars(
                await this.callTool('list_calendars'),
            );
        } catch (e) {
            Logger.warn(
                `[calendar-sources] liste des agendas Google : ${this.safeError(
                    e,
                )}`,
            );
        }
    }

    /** Relit la config (semis compris) ; fichier illisible → on garde l'ancienne. */
    private loadConfig(): void {
        try {
            const { config, written } = readSourcesConfig(
                this.google,
                localYmd(this.now()),
            );
            this.cfg = config;
            this.cfgWritten = written;
            this.cfgKnown = written || this.google !== null;
        } catch (e) {
            if (!(e instanceof SourcesFileError)) throw e;
            Logger.warn(`[calendar-sources] ${e.message}`);
        }
    }

    /** Jette les instantanés d'une source retirée ou dont l'URL/l'agenda a changé. */
    private reconcileSnapshots(): boolean {
        let changed = false;
        const byId = new Map(this.cfg.sources.map((s) => [s.id, s]));
        for (const id of Object.keys(this.snaps)) {
            const s = byId.get(id);
            if (!s || this.snaps[id].fingerprint !== sourceFingerprint(s)) {
                delete this.snaps[id];
                changed = true;
            }
        }
        for (const id of [...this.raw.keys()]) {
            const s = byId.get(id);
            if (!s || this.raw.get(id)!.fingerprint !== sourceFingerprint(s))
                this.raw.delete(id);
        }
        for (const id of [...this.lastTry.keys()])
            if (!this.snaps[id]) this.lastTry.delete(id);
        return changed;
    }

    private readable(): CalendarSource[] {
        return this.cfg.sources.filter(
            (s) =>
                s.enabled && !isUnifiedSource(s, this.cfg.unified.calendarId),
        );
    }

    /** Message d'erreur sûr : borné, et sans jamais une URL de source. */
    private safeError(e: unknown): string {
        let msg = String((e as Error)?.message ?? e);
        for (const s of this.cfg.sources)
            if (s.url && msg.includes(s.url))
                msg = msg.split(s.url).join(maskUrl(s.url));
        return msg.length > MAX_ERROR_CHARS
            ? `${msg.slice(0, MAX_ERROR_CHARS - 1)}…`
            : msg;
    }

    private async readSource(id: string): Promise<void> {
        const s = this.cfg.sources.find((x) => x.id === id);
        if (!s || isUnifiedSource(s, this.cfg.unified.calendarId)) return;
        const now = this.now();
        const today = localYmd(now);
        const to = addDays(today, HORIZON_DAYS);
        const fp = sourceFingerprint(s);
        if (this.snaps[id] && this.snaps[id].fingerprint !== fp)
            delete this.snaps[id];
        this.lastTry.set(id, now.getTime());
        const at = now.toISOString();

        let occs: SourceOccurrence[] | null = null;
        let etag = this.snaps[id]?.etag ?? null;
        let lastModified = this.snaps[id]?.lastModified ?? null;
        let error: string | null = null;
        try {
            if (s.kind === 'google') {
                const res = await this.callTool('list_calendar_events', {
                    calendarId: s.calendarId,
                    startDate: today,
                    endDate: to,
                });
                occs = googleOccurrences(res, id);
            } else {
                if (!s.url) throw new Error('Lien ICS manquant');
                const mem = this.raw.get(id);
                const cond =
                    mem && mem.fingerprint === fp ? { etag, lastModified } : {};
                const r = await fetchIcs(s.url, cond, {
                    fetch: this.fetchImpl,
                });
                let text: string;
                if (r.status === 'not-modified') {
                    if (!mem)
                        throw new Error('réponse 304 sans flux en mémoire');
                    text = mem.text;
                } else {
                    text = r.text;
                    etag = r.etag;
                    lastModified = r.lastModified;
                    this.raw.set(id, { fingerprint: fp, text });
                }
                occs = parseIcs(text, id, today, to);
            }
        } catch (e) {
            error = this.safeError(e);
        }

        // La source a changé (ou disparu) pendant la lecture : résultat jeté.
        const cur = this.cfg.sources.find((x) => x.id === id);
        if (!cur || sourceFingerprint(cur) !== fp) return;

        const prev = this.snaps[id];
        if (error !== null || occs === null) {
            Logger.warn(`[calendar-sources] ${id} : ${error}`);
            this.snaps[id] = prev
                ? { ...prev, lastAttemptAt: at, error }
                : {
                      fingerprint: fp,
                      lastAttemptAt: at,
                      lastOkAt: null,
                      error,
                      emptyStreak: 0,
                      emptySince: null,
                      etag: null,
                      lastModified: null,
                      occurrences: [],
                  };
        } else if (
            occs.length === 0 &&
            prev &&
            prev.occurrences.length > 0 &&
            !this.emptyAccepted(prev, s, now.getTime())
        ) {
            // Flux vide après un instantané non vide : gardé tant que la
            // lecture vide n'a pas été confirmée une période plus tard (tick
            // comme « Actualiser » : deux taps rapprochés ne vident rien).
            Logger.warn(
                `[calendar-sources] ${id} : lecture vide, instantané gardé`,
            );
            this.snaps[id] = {
                ...prev,
                lastAttemptAt: at,
                error: EMPTY_KEPT_ERROR,
                emptyStreak: prev.emptyStreak + 1,
                emptySince:
                    prev.emptyStreak >= 1 && prev.emptySince
                        ? prev.emptySince
                        : at,
                etag,
                lastModified,
            };
        } else {
            this.snaps[id] = {
                fingerprint: fp,
                lastAttemptAt: at,
                lastOkAt: at,
                error: null,
                emptyStreak: 0,
                emptySince: null,
                etag,
                lastModified,
                occurrences: occs,
            };
        }
        this.persist();
        this.updateReady();
        this.rebuild();
    }

    /**
     * Une lecture vide ne remplace un instantané non vide que si une lecture
     * vide précédente date d'au moins une période de lecture de la source.
     */
    private emptyAccepted(
        prev: SourceSnapshot,
        s: CalendarSource,
        nowMs: number,
    ): boolean {
        if (prev.emptyStreak < 1 || !prev.emptySince) return false;
        const since = Date.parse(prev.emptySince);
        if (!Number.isFinite(since)) return false;
        const every = s.kind === 'google' ? GOOGLE_EVERY_MS : ICS_EVERY_MS;
        return nowMs - since >= every;
    }

    private persist(): void {
        try {
            writeCache(this.snaps);
        } catch (e) {
            Logger.warn(
                `[calendar-sources] cache non écrit : ${(e as Error).message}`,
            );
        }
    }

    /** Relit une source tout de suite ; null = id inconnu. */
    refresh(id: string): Promise<SourceStatus | null> {
        return this.enqueue(async () => {
            if (!this.cfg.sources.some((s) => s.id === id)) return null;
            await this.readSource(id);
            return this.statusOf(id);
        });
    }

    // ── Vue ───────────────────────────────────────────────────────────────────

    private rebuild(fire = true): void {
        this.version++;
        this.memo.clear();
        const today = localYmd(this.now());
        const view = this.unifiedEvents(today, addDays(today, HORIZON_DAYS));
        const h = sha1(
            JSON.stringify([
                view.map((u) => [
                    u.key,
                    u.title,
                    u.date,
                    u.endDate,
                    u.allDay,
                    u.start,
                    u.durationMin,
                    u.location,
                    u.description,
                ]),
                this.cfg.sources.map((s) => [s.id, s.name, s.copyToUnified]),
            ]),
        );
        const changed = this.viewHash !== null && h !== this.viewHash;
        this.viewHash = h;
        if (changed && fire) this.emit();
    }

    private emit(): void {
        for (const cb of this.listeners) {
            try {
                cb();
            } catch (e) {
                Logger.warn(
                    `[calendar-sources] onChange en échec : ${
                        (e as Error).message
                    }`,
                );
            }
        }
    }

    private occurrencesBySource(): Record<string, SourceOccurrence[]> {
        const out: Record<string, SourceOccurrence[]> = {};
        for (const [id, s] of Object.entries(this.snaps))
            out[id] = s.occurrences;
        return out;
    }

    ready(): boolean {
        return this.readyFlag;
    }

    /**
     * Sources LUES : chaque source lisible avec un instantané réussi, et
     * l'empreinte de son URL/agenda. Change donc quand une source ajoutée
     * livre sa première lecture, quand une URL changée jette l'instantané et
     * quand la relecture aboutit — jamais une vague de « nouveau / annulé »
     * chez les lecteurs qui comparent d'un poll à l'autre.
     */
    generation(): string {
        const ids = this.readable()
            .filter((s) => {
                const snap = this.snaps[s.id];
                return (
                    !!snap?.lastOkAt &&
                    snap.fingerprint === sourceFingerprint(s)
                );
            })
            .map((s) => `${s.id}:${s.kind}:${this.snaps[s.id]!.fingerprint}`)
            .sort();
        return `unified:${sha1(ids.join('|'))}`;
    }

    unifiedEvents(from: string, to: string): UnifiedEvent[] {
        const k = `${from}|${to}`;
        const hit = this.memo.get(k);
        if (hit) return hit;
        const v = buildView(
            this.cfg,
            this.occurrencesBySource(),
            this.instanceIdFn(),
            from,
            to,
            this.legacyIdsFn(),
        );
        if (this.memo.size >= 8) this.memo.clear();
        this.memo.set(k, v);
        return v;
    }

    agendaEvents(from: string, to: string): AgendaEvent[] {
        return this.unifiedEvents(from, to).map((u) =>
            unifiedToAgendaEvent(u, this.cfg.sources),
        );
    }

    /** Fenêtre à la volée (passé) : Google lu pour la fenêtre, ICS depuis la mémoire. */
    async windowEvents(from: string, to: string): Promise<UnifiedEvent[]> {
        return (await this.windowRead(from, to)).events;
    }

    /**
     * Fenêtre à la volée, avec `partial` vrai si une source n'a pas pu être
     * lue pour la fenêtre (Google en échec, flux ICS pas encore en mémoire
     * après un redémarrage) : ses événements viennent alors de l'instantané,
     * qui ne couvre qu'aujourd'hui → +HORIZON_DAYS.
     */
    private async windowRead(
        from: string,
        to: string,
    ): Promise<{ events: UnifiedEvent[]; partial: boolean }> {
        const map: Record<string, SourceOccurrence[]> = {};
        let partial = false;
        for (const s of this.readable()) {
            const fallback = this.snaps[s.id]?.occurrences ?? [];
            try {
                if (s.kind === 'google') {
                    map[s.id] = await this.googleWindow(s, from, to);
                } else {
                    const mem = this.raw.get(s.id);
                    if (mem && mem.fingerprint === sourceFingerprint(s)) {
                        map[s.id] = parseIcs(mem.text, s.id, from, to);
                    } else {
                        map[s.id] = fallback;
                        partial = true;
                    }
                }
            } catch (e) {
                Logger.warn(
                    `[calendar-sources] ${
                        s.id
                    } : fenêtre ${from}→${to} : ${this.safeError(e)}`,
                );
                map[s.id] = fallback;
                partial = true;
            }
        }
        return {
            events: buildView(
                this.cfg,
                map,
                this.instanceIdFn(),
                from,
                to,
                this.legacyIdsFn(),
            ),
            partial,
        };
    }

    /** Lecture Google d'une fenêtre, mémorisée WINDOW_MEMO_MS (va-et-vient de
     *  l'app) ; deux demandes simultanées partagent la même lecture. Un échec
     *  n'est pas mémorisé. */
    private googleWindow(
        s: CalendarSource,
        from: string,
        to: string,
    ): Promise<SourceOccurrence[]> {
        const k = `${s.id}|${sourceFingerprint(s)}|${from}|${to}`;
        const t = this.now().getTime();
        const hit = this.windowMemo.get(k);
        if (hit && t - hit.at < WINDOW_MEMO_MS) return hit.promise;
        if (this.windowMemo.size >= WINDOW_MEMO_MAX) {
            for (const [key, v] of this.windowMemo)
                if (t - v.at >= WINDOW_MEMO_MS) this.windowMemo.delete(key);
            if (this.windowMemo.size >= WINDOW_MEMO_MAX)
                this.windowMemo.delete(this.windowMemo.keys().next().value!);
        }
        const promise = this.callTool('list_calendar_events', {
            calendarId: s.calendarId,
            startDate: from,
            endDate: to,
        }).then((res) => googleOccurrences(res, s.id));
        const entry = { at: t, promise };
        this.windowMemo.set(k, entry);
        promise.catch(() => {
            if (this.windowMemo.get(k) === entry) this.windowMemo.delete(k);
        });
        return promise;
    }

    /**
     * Fenêtre de l'agenda de l'app : la partie aujourd'hui → +HORIZON_DAYS
     * vient de la vue en mémoire ; seuls le passé (et l'au-delà de l'horizon)
     * sont lus à la volée. Chaque événement appartient à la partie de son jour
     * de début (un événement sur plusieurs jours n'apparaît qu'une fois ; deux
     * occurrences fusionnables ont le même jour de début). `partial` : une
     * lecture à la volée est retombée sur l'instantané.
     */
    async agendaWindow(
        from: string,
        to: string,
    ): Promise<{ events: UnifiedEvent[]; partial: boolean }> {
        const today = localYmd(this.now());
        const yesterday = addDays(today, -1);
        const hEnd = addDays(today, HORIZON_DAYS);
        const events: UnifiedEvent[] = [];
        let partial = false;
        if (from < today) {
            const r = await this.windowRead(from, to < today ? to : yesterday);
            events.push(...r.events);
            partial ||= r.partial;
        }
        if (to >= today && from <= hEnd) {
            const lo = from > today ? from : today;
            const hi = to < hEnd ? to : hEnd;
            events.push(
                ...this.unifiedEvents(lo, hi).filter(
                    (u) => from >= today || u.date >= today,
                ),
            );
        }
        if (to > hEnd) {
            const lo = from > hEnd ? from : addDays(hEnd, 1);
            const r = await this.windowRead(lo, to);
            events.push(
                ...r.events.filter((u) => from > hEnd || u.date > hEnd),
            );
            partial ||= r.partial;
        }
        events.sort(
            (a, b) =>
                a.date.localeCompare(b.date) ||
                Number(b.allDay) - Number(a.allDay) ||
                (a.start ?? '').localeCompare(b.start ?? '') ||
                a.title.localeCompare(b.title) ||
                a.key.localeCompare(b.key),
        );
        return { events, partial };
    }

    // ── Config ────────────────────────────────────────────────────────────────

    config(): SourcesConfig {
        return JSON.parse(JSON.stringify(this.cfg));
    }

    googleCalendars(): GoogleCalendarInfo[] | null {
        return this.google ? this.google.map((g) => ({ ...g })) : null;
    }

    /** Liste Google à jour (routes : avant une première modification). */
    async loadGoogleCalendars(): Promise<GoogleCalendarInfo[] | null> {
        await this.refreshGoogleList();
        this.loadConfig();
        return this.googleCalendars();
    }

    /**
     * Modifie la config (fichier écrit), puis vue reconstruite, onChange, et
     * lecture immédiate des sources nouvelles ou changées si le service tourne.
     */
    mutate<T>(fn: (cfg: SourcesConfig) => T): T {
        this.loadConfig();
        // Semis jamais écrit sans la vraie liste Google : il perdrait les agendas
        // et leurs rôles (Famille deviendrait « perso » au retour de la liste).
        if (!this.cfgWritten && !this.google) throw new SourcesNotReadyError();
        const result = mutateSourcesConfig(this.google, fn);
        this.loadConfig();
        if (this.reconcileSnapshots()) this.persist();
        this.rebuild(false);
        this.emit();
        if (this.started) this.enqueueTick();
        return result;
    }

    statusOf(id: string): SourceStatus {
        const s = this.snaps[id];
        const lastOkAt = s?.lastOkAt ?? null;
        const ok = lastOkAt ? Date.parse(lastOkAt) : NaN;
        return {
            lastOkAt,
            lastAttemptAt: s?.lastAttemptAt ?? null,
            count: s?.occurrences.length ?? 0,
            error: s?.error ?? null,
            stale: !Number.isFinite(ok) || this.now().getTime() - ok > STALE_MS,
        };
    }

    /** Occurrences brutes (avant renommage) du dernier instantané d'une source. */
    sourceOccurrences(id: string): SourceOccurrence[] {
        return (this.snaps[id]?.occurrences ?? []).map((o) => ({
            ...o,
            attendees: [...o.attendees],
        }));
    }

    /** Sources recopiées dans « Unifié » sans aucune lecture réussie encore. */
    pendingSources(): string[] {
        return this.readable()
            .filter((s) => s.copyToUnified && !this.snaps[s.id]?.lastOkAt)
            .map((s) => s.id);
    }

    /**
     * Sources gelées pour « Unifié » : jamais lues, ou dernière lecture en
     * échec (instantané gardé, flux vide en attente compris). Les événements
     * dont elles sont membres n'y sont jamais retirés ; les autres, si.
     * Recopiées ou non : un membre non recopié d'un événement fusionné compte.
     */
    frozenSources(): string[] {
        return this.readable()
            .filter((s) => {
                const snap = this.snaps[s.id];
                return !snap?.lastOkAt || snap.error !== null;
            })
            .map((s) => s.id);
    }

    /** Sources suivies (hors « ignorées ») sans lecture réussie depuis `ms`. */
    lateSources(ms: number): string[] {
        const limit = this.now().getTime() - ms;
        return this.readable()
            .filter((s) => {
                const ok = Date.parse(this.snaps[s.id]?.lastOkAt ?? '');
                return s.role !== 'ignore' && !(ok >= limit);
            })
            .map((s) => s.id);
    }

    onChange(cb: () => void): void {
        this.listeners.push(cb);
    }
}

let service: CalendarSourcesService | null = null;

export function setCalendarSourcesService(
    s: CalendarSourcesService | null,
): void {
    service = s;
}

export function getCalendarSourcesService(): CalendarSourcesService | null {
    return service;
}
