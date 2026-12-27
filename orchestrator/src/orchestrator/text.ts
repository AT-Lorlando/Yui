// Petites mises en forme de texte, pures.

/** Une ligne, au plus `max` caractères, coupée entre deux mots par « … ». */
export function clipWords(s: string, max: number): string {
    const t = s.replace(/\s+/g, ' ').trim();
    if (t.length <= max) return t;
    const cut = t.slice(0, max - 1);
    const space = cut.lastIndexOf(' ');
    // Un seul mot trop long se coupe au milieu.
    const head = t[max - 1] === ' ' || space <= 0 ? cut : cut.slice(0, space);
    return `${head.replace(/[\s,;:.…-]+$/, '')}…`;
}
