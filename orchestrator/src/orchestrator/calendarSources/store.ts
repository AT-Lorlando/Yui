// Persistance des sources : data/config/calendar-sources.json
// ({sources, renames, unmerge, unified}). Absent → semis recalculé depuis la
// liste Google à chaque lecture, JAMAIS écrit avant la première modification
// (comme schedule.json). Illisible → SourcesFileError (jamais écrasé).
// Une entrée invalide est ignorée (warn) et conservée telle quelle à l'écriture.

import * as fs from 'fs';
import * as path from 'path';
import { dataPath } from '@yui/shared';
import Logger from '../../logger';
import { addDays, localYmd } from '../schedule/dayPlan';
import { safeJsonError } from './safeJson';
import {
    CalendarSource,
    GoogleCalendarInfo,
    RenameRule,
    SourcesConfig,
    UnmergePair,
    EventName,
    normalizeRename,
    normalizeSource,
    normalizeStoredSource,
    normalizeUnmerge,
    normalizeEventName,
    sameGoogleCalendar,
    seedSources,
} from './model';

/** Paires « ne pas fusionner » gardées 7 jours après leur date. */
const UNMERGE_KEEP_DAYS = 7;

function file(): string {
    return dataPath('calendar-sources.json');
}

export class SourcesFileError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'SourcesFileError';
    }
}

interface Loaded {
    config: SourcesConfig;
    written: boolean;
    /**
     * Agendas Google déjà vus (au semis, ajoutés, ou portés par une source) :
     * seuls les autres sont ajoutés comme « nouveaux » — une source Google
     * supprimée ne revient donc pas.
     */
    knownGoogle: string[];
    invalid: {
        sources: unknown[];
        renames: unknown[];
        unmerge: unknown[];
        names: unknown[];
    };
}

function emptyInvalid(): Loaded['invalid'] {
    return { sources: [], renames: [], unmerge: [], names: [] };
}

function arr(v: unknown): unknown[] {
    return Array.isArray(v) ? v : [];
}

/** Message d'erreur sûr : jamais l'URL d'une source (secret). */
function why(e: unknown): string {
    return (e as Error)?.message ?? String(e);
}

function load(google: GoogleCalendarInfo[] | null, today: string): Loaded {
    const f = file();
    if (!fs.existsSync(f)) {
        return {
            config: {
                sources: seedSources(google ?? [], null),
                renames: [],
                unmerge: [],
                names: [],
                unified: { enabled: false, calendarId: null },
            },
            written: false,
            knownGoogle: (google ?? []).map((g) => g.id).filter(Boolean),
            invalid: emptyInvalid(),
        };
    }
    let raw: unknown;
    let text: string | undefined;
    try {
        text = fs.readFileSync(f, 'utf8');
        raw = JSON.parse(text);
    } catch (e) {
        // Jamais le message natif : il cite le contenu (URL ICS secrètes).
        throw new SourcesFileError(
            `calendar-sources.json illisible : ${safeJsonError(e, text)}`,
        );
    }
    if (
        !raw ||
        typeof raw !== 'object' ||
        Array.isArray(raw) ||
        !Array.isArray((raw as { sources?: unknown }).sources)
    )
        throw new SourcesFileError(
            'calendar-sources.json : forme inattendue (attendu {sources: [...]})',
        );
    const r = raw as Record<string, unknown>;
    const u = (r.unified ?? {}) as Record<string, unknown>;
    const unified = {
        enabled: u.enabled === true,
        calendarId:
            typeof u.calendarId === 'string' && u.calendarId
                ? u.calendarId
                : null,
    };

    const invalid = emptyInvalid();
    const sources: CalendarSource[] = [];
    for (const entry of arr(r.sources)) {
        try {
            sources.push(
                normalizeStoredSource(entry, {
                    sources,
                    unifiedId: unified.calendarId,
                }),
            );
        } catch (e) {
            invalid.sources.push(entry);
            const id = (entry as { id?: unknown } | null)?.id;
            Logger.warn(
                `[calendar-sources] source ignorée${
                    typeof id === 'string' ? ` (${id})` : ''
                } : ${why(e)}`,
            );
        }
    }
    const renames: RenameRule[] = [];
    for (const entry of arr(r.renames)) {
        try {
            const id = (entry as { id?: unknown } | null)?.id;
            if (typeof id !== 'string' || !id)
                throw new Error('identifiant manquant');
            if (renames.some((x) => x.id === id))
                throw new Error(`identifiant en double : ${id}`);
            renames.push(normalizeRename(entry, sources, id));
        } catch (e) {
            invalid.renames.push(entry);
            Logger.warn(`[calendar-sources] renommage ignoré : ${why(e)}`);
        }
    }
    const cutoff = addDays(today, -UNMERGE_KEEP_DAYS);
    const unmerge: UnmergePair[] = [];
    for (const entry of arr(r.unmerge)) {
        try {
            const p = normalizeUnmerge(entry);
            if (p.date < cutoff) continue;
            unmerge.push(p);
        } catch (e) {
            invalid.unmerge.push(entry);
            Logger.warn(`[calendar-sources] paire ignorée : ${why(e)}`);
        }
    }

    const names: EventName[] = [];
    for (const entry of arr(r.names)) {
        try {
            const n = normalizeEventName(entry);
            if (n.date < cutoff) continue;
            names.push(n);
        } catch (e) {
            invalid.names.push(entry);
            Logger.warn(`[calendar-sources] nom affiché ignoré : ${why(e)}`);
        }
    }

    const config: SourcesConfig = { sources, renames, unmerge, names, unified };
    const knownGoogle = arr(r.knownGoogle).filter(
        (x): x is string => typeof x === 'string' && !!x,
    );
    for (const s of [...sources, ...storedGoogleIds(invalid.sources)])
        if (s.kind === 'google' && s.calendarId) knownGoogle.push(s.calendarId);
    const loaded: Loaded = { config, written: true, knownGoogle, invalid };

    if (google) {
        // Une source qui désigne un « Unifié » (d'une autre instance, ajoutée
        // avant que le marqueur soit connu) : retirée.
        const unifiedCals = google.filter((g) => g.unified);
        const before = sources.length;
        for (let i = sources.length - 1; i >= 0; i--) {
            const s = sources[i];
            if (
                s.kind === 'google' &&
                s.calendarId &&
                unifiedCals.some((g) =>
                    sameGoogleCalendar(s.calendarId!, g.id, google),
                )
            ) {
                Logger.info(
                    `[calendar-sources] source retirée (agenda Unifié) : ${s.id}`,
                );
                sources.splice(i, 1);
            }
        }
        let added = sources.length !== before;
        // Agendas Google apparus depuis : ajoutés en « perso », marqués nouveaux.
        for (const g of google) {
            if (!g.id || g.unified) continue;
            if (
                unified.calendarId &&
                sameGoogleCalendar(g.id, unified.calendarId, google)
            )
                continue;
            const known = knownGoogle.some((k) =>
                sameGoogleCalendar(k, g.id, google),
            );
            if (known) continue;
            knownGoogle.push(g.id);
            try {
                const s = normalizeSource(
                    {
                        name: (g.name || g.id).slice(0, 60),
                        kind: 'google',
                        calendarId: g.id,
                        role: 'perso',
                    },
                    {
                        sources: [
                            ...sources,
                            ...storedIds(invalid.sources).map(
                                (id) => ({ id } as CalendarSource),
                            ),
                        ],
                        google,
                        unifiedId: unified.calendarId,
                    },
                );
                s.isNew = true;
                sources.push(s);
                added = true;
                Logger.info(
                    `[calendar-sources] nouvel agenda Google ajouté : ${s.id}`,
                );
            } catch (e) {
                Logger.warn(
                    `[calendar-sources] agenda Google non ajouté : ${why(e)}`,
                );
            }
        }
        if (added) write(loaded);
    }
    return loaded;
}

function storedIds(raws: unknown[]): string[] {
    return raws
        .map((x) => (x as { id?: unknown } | null)?.id)
        .filter((id): id is string => typeof id === 'string');
}

/** Agendas Google des entrées invalides : ne pas les ré-ajouter en double. */
function storedGoogleIds(raws: unknown[]): CalendarSource[] {
    const out: CalendarSource[] = [];
    for (const x of raws) {
        const r = x as { kind?: unknown; calendarId?: unknown } | null;
        if (r?.kind === 'google' && typeof r.calendarId === 'string')
            out.push({
                kind: 'google',
                calendarId: r.calendarId,
            } as CalendarSource);
    }
    return out;
}

function write(loaded: Loaded): void {
    const f = file();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const { config, invalid } = loaded;
    const known = new Set(loaded.knownGoogle);
    for (const s of config.sources)
        if (s.kind === 'google' && s.calendarId) known.add(s.calendarId);
    loaded.knownGoogle = [...known];
    const body = {
        sources: [...config.sources, ...invalid.sources],
        renames: [...config.renames, ...invalid.renames],
        unmerge: [...config.unmerge, ...invalid.unmerge],
        names: [...(config.names ?? []), ...invalid.names],
        unified: config.unified,
        knownGoogle: loaded.knownGoogle,
    };
    const tmp = `${f}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(body, null, 2));
    fs.renameSync(tmp, f);
    loaded.written = true;
}

/**
 * Config courante (semis compris). `google` = liste des agendas Google si
 * connue (null : pas de semis ni d'ajout). Lève `SourcesFileError`.
 */
export function readSourcesConfig(
    google: GoogleCalendarInfo[] | null,
    today: string = localYmd(new Date()),
): { config: SourcesConfig; written: boolean } {
    const { config, written } = load(google, today);
    return { config, written };
}

/** Lit (semis compris), applique `fn`, écrit. Lève `SourcesFileError`. */
export function mutateSourcesConfig<T>(
    google: GoogleCalendarInfo[] | null,
    fn: (cfg: SourcesConfig) => T,
): T {
    const loaded = load(google, localYmd(new Date()));
    const result = fn(loaded.config);
    write(loaded);
    return result;
}
