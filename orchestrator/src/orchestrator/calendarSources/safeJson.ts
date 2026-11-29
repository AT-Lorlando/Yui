// Messages d'erreur de lecture JSON qui ne citent JAMAIS le contenu du
// fichier : depuis Node 20, `JSON.parse` recopie le texte autour de l'erreur
// (« Unexpected token 'h', "…https://…" is not valid JSON »), et le fichier
// des sources contient des URL ICS secrètes. Seule une position est gardée.

/** « JSON invalide (ligne L, colonne C) », « illisible (EACCES) »… sans contenu. */
export function safeJsonError(e: unknown, text?: string): string {
    if (e instanceof SyntaxError) {
        const msg = e.message;
        const lc = /\(line (\d+) column (\d+)\)/.exec(msg);
        if (lc) return `JSON invalide (ligne ${lc[1]}, colonne ${lc[2]})`;
        const pos = /at position (\d+)/.exec(msg);
        if (pos && typeof text === 'string') {
            const before = text.slice(0, Number(pos[1]));
            const lines = before.split('\n');
            return `JSON invalide (ligne ${lines.length}, colonne ${
                lines[lines.length - 1].length + 1
            })`;
        }
        if (/end of JSON input/i.test(msg)) return 'JSON invalide (tronqué)';
        return 'JSON invalide';
    }
    const code = (e as { code?: unknown } | null)?.code;
    return typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code)
        ? `lecture impossible (${code})`
        : 'lecture impossible';
}
