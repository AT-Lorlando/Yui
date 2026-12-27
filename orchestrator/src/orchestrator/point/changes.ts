// Ce que Yui a changé à la demande de Jérémy, en clair et annulable.

import { randomBytes } from 'crypto';
import {
    isUrgent,
    withUrgent,
    type TechoCard,
    type TechoCardPatch,
} from '../techo/cards';
import type { PointItem } from './model';
import { dayLabel } from './view';

/** Ce qui a été fait ; `card` est la tâche telle que Yui l'a laissée. */
export type Undo =
    | { kind: 'created'; card: TechoCard }
    | { kind: 'patched'; card: TechoCard; before: TechoCard }
    | { kind: 'done'; card: TechoCard }
    | { kind: 'handled'; item: PointItem };

export interface Change {
    id: string;
    at: number;
    label: string;
    undo: Undo;
}

export const CHANGES_MAX = 20;

export const newChange = (label: string, undo: Undo, now: Date): Change => ({
    id: randomBytes(4).toString('hex'),
    at: now.getTime(),
    label,
    undo,
});

/** Échéance dite : « lundi », « lundi 18:00 ». */
const due = (c: TechoCard, today: string): string =>
    `${dayLabel(c.dueDate!, today)}${c.dueTime ? ` ${c.dueTime}` : ''}`;

export const createdLabel = (c: TechoCard, today: string): string =>
    `Ajoutée : ${c.title}${c.dueDate ? `, ${due(c, today)}` : ''}`;

/** « Relire le contrat : pour lundi, urgent ». */
export function patchedLabel(
    before: TechoCard,
    after: TechoCard,
    today: string,
): string {
    const parts = [
        after.title !== before.title && `devient « ${after.title} »`,
        (after.dueDate !== before.dueDate ||
            after.dueTime !== before.dueTime) &&
            (after.dueDate ? `pour ${due(after, today)}` : 'sans date'),
        isUrgent(after) !== isUrgent(before) &&
            (isUrgent(after) ? 'urgent' : 'plus urgent'),
        after.body !== before.body && 'note modifiée',
    ].filter(Boolean);
    return `${before.title} : ${parts.join(', ') || 'inchangée'}`;
}

/** Rien n'a bougé dans Techō depuis que Yui l'a créée. */
export function isIntact(made: TechoCard, cur: TechoCard): boolean {
    const content = (c: TechoCard) =>
        JSON.stringify([
            c.title,
            c.body,
            [...c.tags].sort(),
            c.list,
            c.dueDate,
            c.dueTime,
            c.state,
        ]);
    return content(made) === content(cur);
}

/** De quoi remettre ce que Yui a changé ; null si Jérémy l'a changé depuis. */
export function undoPatch(
    before: TechoCard,
    after: TechoCard,
    cur: TechoCard,
): TechoCardPatch | null {
    const patch: TechoCardPatch = {};
    let moved = false;
    const restore = (value: (c: TechoCard) => unknown, old: TechoCardPatch) => {
        if (value(after) === value(before) || value(cur) === value(before))
            return;
        if (value(cur) === value(after)) Object.assign(patch, old);
        else moved = true;
    };
    restore((c) => c.title, { title: before.title });
    restore((c) => c.body, { body: before.body });
    // Yui ne pose que « urgent » : les autres étiquettes sont à lui.
    restore(isUrgent, { tags: withUrgent(cur.tags, isUrgent(before)) });
    restore((c) => `${c.dueDate} ${c.dueTime}`, {
        dueDate: before.dueDate,
        ...(before.dueDate ? { dueTime: before.dueTime } : {}),
    });
    return moved ? null : patch;
}
