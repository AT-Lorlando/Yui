// « En ce moment » : ce qui occupe Jérémy (une mission qui démarre, un
// déménagement…). Modèle pur ; le contenu est personnel : jamais journalisé.

import { isYmd } from '../schedule/dayPlan';

export interface NowContext {
    id: string;
    title: string;
    note: string | null;
    /** Dernier jour où le contexte compte (inclus), AAAA-MM-JJ. */
    until: string | null;
    createdAt: number;
}

export type NowInput = Pick<NowContext, 'title' | 'note' | 'until'>;

export const NOW_MAX = 12;
export const NOW_TITLE_MAX = 60;
export const NOW_NOTE_MAX = 300;

/** Texte sur une ligne (un retour à la ligne casserait le prompt système). */
function oneLine(raw: unknown, what: string, max: number): string | null {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'string') throw new Error(`${what} : texte attendu`);
    const t = raw.replace(/\s+/g, ' ').trim();
    if (!t) return null;
    if (t.length > max) throw new Error(`${what} : ${max} caractères au plus`);
    return t;
}

/** Valide une saisie ; lève une erreur en français. */
export function normalizeNow(raw: unknown, today: string): NowInput {
    const r = (raw && typeof raw === 'object' ? raw : {}) as Record<
        string,
        unknown
    >;
    const title = oneLine(r.title, 'Titre', NOW_TITLE_MAX);
    if (!title) throw new Error('Titre manquant');
    const note = oneLine(r.note, 'Détail', NOW_NOTE_MAX);
    const until = r.until === '' ? null : r.until ?? null;
    if (until !== null) {
        if (!isYmd(until)) throw new Error('Date de fin invalide (AAAA-MM-JJ)');
        if (until < today) throw new Error('Date de fin déjà passée');
    }
    return { title, note, until };
}

export function activeNow(list: NowContext[], today: string): NowContext[] {
    return list.filter((c) => c.until === null || c.until >= today);
}

/** Section du prompt système, '' sans contexte. */
export function nowPromptSection(list: NowContext[]): string {
    if (list.length === 0) return '';
    const lines = list.map(
        (c) =>
            `- ${c.title}${c.until ? ` (jusqu'au ${c.until})` : ''}${
                c.note ? ` : ${c.note}` : ''
            }`,
    );
    return (
        '## En ce moment\n\n' +
        "Ce qui occupe Jérémy ces temps-ci, noté par lui. Sers-t'en pour " +
        'comprendre une demande et juger ce qui compte ; ne récite pas cette liste.\n\n' +
        lines.join('\n')
    );
}
