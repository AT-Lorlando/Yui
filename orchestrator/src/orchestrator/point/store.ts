// data/state/point.json : le dernier point et ce que Jérémy en a fait. Contenu
// personnel, jamais journalisé. Abîmé, il repart vide : tout se relit.

import * as fs from 'fs';
import * as path from 'path';
import { dataPath } from '@yui/shared';
import Logger from '../../logger';
import { safeJsonError } from '../calendarSources/safeJson';
import type { Change } from './changes';
import type { Marks } from './marks';
import type { Point } from './model';

export interface PointState {
    /** null = jamais fait, ou effacé. */
    point: Point | null;
    lastAt: number | null;
    /** Dernier point d'un jour précédent. */
    previousAt: number | null;
    clearedAt: number | null;
    /** Jour du dernier point du matin, AAAA-MM-JJ. */
    morning: string | null;
    marks: Marks;
    /** Élément dont une suggestion a été acceptée ou refusée → quand. */
    decided: Record<string, number>;
    changes: Change[];
}

const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);

const isPoint = (v: unknown): v is Point =>
    isObject(v) &&
    isObject(v.links) &&
    [v.items, v.done, v.order, v.suggestions, v.failed].every(Array.isArray);

export function loadPointState(): PointState {
    const f = dataPath('point.json');
    let raw: Record<string, unknown> = {};
    let text: string | undefined;
    try {
        if (fs.existsSync(f)) {
            text = fs.readFileSync(f, 'utf8');
            const parsed = JSON.parse(text);
            if (isObject(parsed)) raw = parsed;
        }
    } catch (e) {
        Logger.warn(`[point] état illisible : ${safeJsonError(e, text)}`);
    }
    const num = (v: unknown) => (typeof v === 'number' ? v : null);
    return {
        point: isPoint(raw.point) ? raw.point : null,
        lastAt: num(raw.lastAt),
        previousAt: num(raw.previousAt),
        clearedAt: num(raw.clearedAt),
        morning: typeof raw.morning === 'string' ? raw.morning : null,
        marks: isObject(raw.marks) ? (raw.marks as Marks) : {},
        decided: isObject(raw.decided)
            ? (raw.decided as Record<string, number>)
            : {},
        changes: Array.isArray(raw.changes) ? (raw.changes as Change[]) : [],
    };
}

export function savePointState(state: PointState): void {
    const f = dataPath('point.json');
    try {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(`${f}.tmp`, JSON.stringify(state));
        fs.renameSync(`${f}.tmp`, f);
    } catch (e) {
        Logger.warn(`[point] état non écrit : ${safeJsonError(e)}`);
    }
}
