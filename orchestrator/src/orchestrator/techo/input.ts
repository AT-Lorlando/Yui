// Saisie d'une tâche (voix, page Point) → carte Techō. Pur ; les erreurs se
// disent telles quelles. Rien n'est inventé : un champ absent reste absent.

import { addDays, isYmd, localYmd } from '../schedule/dayPlan';
import {
    isUrgent,
    withUrgent,
    type TechoCard,
    type TechoCardInput,
    type TechoCardPatch,
} from './cards';

export const TASK_TITLE_MAX = 200;
export const TASK_NOTE_MAX = 2000;

/** Ce que rend le LLM (ou l'app) ; '' ou null vide un champ à la modification. */
export interface TaskFields {
    title?: unknown;
    note?: unknown;
    date?: unknown;
    time?: unknown;
    urgent?: unknown;
}

/** Consigne commune aux LLM qui remplissent `date` et `time`. */
export const VAGUE_TIME =
    "Une heure sans jour : l'heure seule, ce sera la prochaine fois qu'il est cette heure. " +
    "« Ce matin » : aujourd'hui 09:00 ; « cet après-midi » : 14:00 ; « ce soir » : 19:00 ; si c'est déjà passé, aujourd'hui sans heure.";

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const given = (v: unknown): boolean => v !== undefined;
const blank = (v: unknown): boolean =>
    !given(v) || v === null || (typeof v === 'string' && !v.trim());

function readTitle(v: unknown): string {
    const t = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
    if (!t) throw new Error('titre manquant');
    if (t.length > TASK_TITLE_MAX)
        throw new Error(
            `titre trop long (${TASK_TITLE_MAX} caractères au plus)`,
        );
    return t;
}

function readNote(v: unknown): string {
    if (blank(v)) return '';
    if (typeof v !== 'string') throw new Error('note invalide');
    if (v.trim().length > TASK_NOTE_MAX)
        throw new Error(
            `note trop longue (${TASK_NOTE_MAX} caractères au plus)`,
        );
    return v.trim();
}

function readDate(v: unknown, today: string): string | null {
    if (blank(v)) return null;
    if (!isYmd(v)) throw new Error('date invalide (AAAA-MM-JJ)');
    if (v < today) throw new Error(`date déjà passée (${v})`);
    return v;
}

function readTime(v: unknown): string | null {
    if (blank(v)) return null;
    if (typeof v !== 'string' || !HM.test(v))
        throw new Error('heure invalide (HH:MM)');
    return v;
}

const isPast = (date: string, time: string, now: Date): boolean =>
    date === localYmd(now) &&
    time <=
        `${String(now.getHours()).padStart(2, '0')}:${String(
            now.getMinutes(),
        ).padStart(2, '0')}`;

/** Une heure sans jour : la prochaine fois qu'il sera cette heure. */
function nextDay(time: string, now: Date): string {
    const today = localYmd(now);
    return isPast(today, time, now) ? addDays(today, 1) : today;
}

export function newTask(raw: TaskFields, now = new Date()): TechoCardInput {
    const title = readTitle(raw.title);
    const body = readNote(raw.note);
    const dueTime = readTime(raw.time);
    const dueDate =
        readDate(raw.date, localYmd(now)) ?? (dueTime && nextDay(dueTime, now));
    if (dueDate && dueTime && isPast(dueDate, dueTime, now))
        throw new Error(`heure déjà passée (${dueTime})`);
    return {
        title,
        ...(body ? { body } : {}),
        ...(raw.urgent === true ? { tags: withUrgent([], true) } : {}),
        ...(dueDate ? { dueDate } : {}),
        ...(dueTime ? { dueTime } : {}),
    };
}

/** Seulement les champs donnés qui changent quelque chose ; {} = rien. */
export function taskPatch(
    raw: TaskFields,
    cur: TechoCard,
    now = new Date(),
): TechoCardPatch {
    const patch: TechoCardPatch = {};
    if (given(raw.title)) {
        const title = readTitle(raw.title);
        if (title !== cur.title) patch.title = title;
    }
    if (given(raw.note)) {
        const body = readNote(raw.note);
        if (body !== cur.body) patch.body = body;
    }
    if (typeof raw.urgent === 'boolean' && raw.urgent !== isUrgent(cur))
        patch.tags = withUrgent(cur.tags, raw.urgent);

    const today = localYmd(now);
    const asked = readTime(raw.time);
    let date = given(raw.date) ? readDate(raw.date, today) : cur.dueDate;
    let time = given(raw.time) ? asked : cur.dueTime;
    if (asked && (date === null || date < today)) date = nextDay(asked, now);
    if (date === null) {
        time = null; // Techō retire l'heure avec la date.
    } else if (time && isPast(date, time, now)) {
        if (given(raw.time)) throw new Error(`heure déjà passée (${time})`);
        // Ramenée à aujourd'hui avec une heure passée : la journée entière.
        if (date !== cur.dueDate) time = null;
    }
    if (date !== cur.dueDate) patch.dueDate = date;
    if (date !== null && time !== cur.dueTime) patch.dueTime = time;
    return patch;
}
