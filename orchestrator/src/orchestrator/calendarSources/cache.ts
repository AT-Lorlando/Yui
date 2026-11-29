// Dernier bon instantané par source : data/state/calendar-sources-cache.json.
// Restauré au démarrage (vue prête tout de suite, mêmes ids d'un redémarrage
// à l'autre). Ne contient JAMAIS l'URL d'une source ICS (secret) : la source
// est reconnue par une empreinte (hash) de son URL ou de son agenda.

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { dataPath } from '@yui/shared';
import Logger from '../../logger';
import type { CalendarSource } from './model';
import type { SourceOccurrence } from './occurrence';
import { safeJsonError } from './safeJson';

export interface SourceSnapshot {
    fingerprint: string;
    lastAttemptAt: string | null;
    lastOkAt: string | null;
    error: string | null;
    /** Lectures vides consécutives refusées après un instantané non vide. */
    emptyStreak: number;
    /** Date ISO de la première de ces lectures vides (null sinon). */
    emptySince: string | null;
    etag: string | null;
    lastModified: string | null;
    occurrences: SourceOccurrence[];
}

function file(): string {
    return dataPath('calendar-sources-cache.json');
}

/** Empreinte d'une source : change avec son URL ou son agenda, sans les révéler. */
export function sourceFingerprint(
    s: Pick<CalendarSource, 'kind' | 'url' | 'calendarId'>,
): string {
    return createHash('sha256')
        .update(`${s.kind}${s.url ?? s.calendarId ?? ''}`)
        .digest('hex')
        .slice(0, 16);
}

function strOrNull(v: unknown): string | null {
    return typeof v === 'string' ? v : null;
}

/** null = pas de fichier (ou illisible : traité comme absent). */
export function readCache(): Record<string, SourceSnapshot> | null {
    const f = file();
    if (!fs.existsSync(f)) return null;
    let raw: unknown;
    let text: string | undefined;
    try {
        text = fs.readFileSync(f, 'utf8');
        raw = JSON.parse(text);
    } catch (e) {
        // Le message natif citerait le contenu (événements privés).
        Logger.warn(
            `[calendar-sources] cache illisible, ignoré : ${safeJsonError(
                e,
                text,
            )}`,
        );
        return null;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out: Record<string, SourceSnapshot> = {};
    for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
        const s = v as Record<string, unknown> | null;
        if (
            !s ||
            typeof s.fingerprint !== 'string' ||
            !Array.isArray(s.occurrences)
        )
            continue;
        out[id] = {
            fingerprint: s.fingerprint,
            lastAttemptAt: strOrNull(s.lastAttemptAt),
            lastOkAt: strOrNull(s.lastOkAt),
            error: strOrNull(s.error),
            emptyStreak: typeof s.emptyStreak === 'number' ? s.emptyStreak : 0,
            emptySince: strOrNull(s.emptySince),
            etag: strOrNull(s.etag),
            lastModified: strOrNull(s.lastModified),
            occurrences: (s.occurrences as unknown[]).filter(
                (o): o is SourceOccurrence =>
                    !!o &&
                    typeof o === 'object' &&
                    typeof (o as SourceOccurrence).key === 'string' &&
                    (o as SourceOccurrence).sourceId === id &&
                    typeof (o as SourceOccurrence).date === 'string',
            ),
        };
    }
    return out;
}

export function writeCache(c: Record<string, SourceSnapshot>): void {
    const f = file();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(c));
    fs.renameSync(tmp, f);
}
