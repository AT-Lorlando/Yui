// data/config/now.json — jamais versionné, jamais journalisé (titres et notes
// personnels). Fichier abîmé : rien n'est lu, et surtout rien n'est écrasé.

import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { dataPath } from '@yui/shared';
import Logger from '../../logger';
import { fold } from '../calendarSources/rename';
import { safeJsonError } from '../calendarSources/safeJson';
import { localYmd } from '../schedule/dayPlan';
import { activeNow, normalizeNow, NOW_MAX, type NowContext } from './model';

export class NowFileError extends Error {}

/** Limite atteinte ou titre déjà pris : à dire tel quel. */
export class NowConflictError extends Error {}

function parseEntry(raw: unknown): NowContext | null {
    const r = raw as Record<string, unknown> | null;
    if (!r || typeof r.id !== 'string' || !r.id) return null;
    try {
        // '0000-01-01' : une date passée est lue (puis filtrée), pas refusée.
        return {
            id: r.id,
            ...normalizeNow(r, '0000-01-01'),
            createdAt: Number.isFinite(r.createdAt)
                ? (r.createdAt as number)
                : 0,
        };
    } catch {
        return null;
    }
}

function readAll(): NowContext[] {
    const f = dataPath('now.json');
    if (!fs.existsSync(f)) return [];
    let text: string | undefined;
    try {
        text = fs.readFileSync(f, 'utf8');
        const raw = JSON.parse(text);
        if (!Array.isArray(raw)) throw new Error('liste attendue');
        return raw.map(parseEntry).filter((c): c is NowContext => c !== null);
    } catch (e) {
        throw new NowFileError(
            `« En ce moment » illisible : ${safeJsonError(e, text)}`,
        );
    }
}

function write(list: NowContext[]): void {
    const f = dataPath('now.json');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
    fs.renameSync(tmp, f);
}

/** Contextes en cours ; lève `NowFileError` si le fichier est illisible. */
export function listNow(now = new Date()): NowContext[] {
    return activeNow(readAll(), localYmd(now));
}

/** Comme `listNow`, mais [] si le fichier est illisible (journalisé). */
export function readNow(now = new Date()): NowContext[] {
    try {
        return listNow(now);
    } catch (e) {
        Logger.warn(`[now] ${(e as Error).message}`);
        return [];
    }
}

/** Ajoute un contexte, ou remplace celui qui porte déjà ce titre. */
export function saveNow(input: unknown, now = new Date()): NowContext {
    const today = localYmd(now);
    const clean = normalizeNow(input, today);
    const list = activeNow(readAll(), today);
    const same = list.find((c) => fold(c.title) === fold(clean.title));
    if (!same && list.length >= NOW_MAX)
        throw new NowConflictError(
            `« En ce moment » est plein (${NOW_MAX} au plus)`,
        );
    const out: NowContext = {
        id: same?.id ?? `now-${randomBytes(4).toString('hex')}`,
        ...clean,
        createdAt: same?.createdAt ?? now.getTime(),
    };
    write(same ? list.map((c) => (c === same ? out : c)) : [...list, out]);
    return out;
}

/** Remplace un contexte ; null s'il n'existe pas (ou plus). */
export function updateNow(
    id: string,
    input: unknown,
    now = new Date(),
): NowContext | null {
    const today = localYmd(now);
    const clean = normalizeNow(input, today);
    const list = activeNow(readAll(), today);
    const cur = list.find((c) => c.id === id);
    if (!cur) return null;
    if (list.some((c) => c !== cur && fold(c.title) === fold(clean.title)))
        throw new NowConflictError('Ce titre est déjà dans la liste');
    const out: NowContext = { ...cur, ...clean };
    write(list.map((c) => (c === cur ? out : c)));
    return out;
}

export function removeNow(id: string): boolean {
    const list = readAll();
    const rest = list.filter((c) => c.id !== id);
    if (rest.length === list.length) return false;
    write(rest);
    return true;
}
