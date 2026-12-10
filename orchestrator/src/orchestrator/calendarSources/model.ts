// Sources de l'agenda unifié : modèle pur (validation, masque d'URL, semis).
// Spec : docs/superpowers/specs/2026-11-28-agenda-unifie-design.md.
//
// Une URL ICS est un SECRET (quiconque l'a lit l'agenda) : aucun message
// d'erreur de ce module ne la contient, et l'API ne renvoie que `maskUrl`.

import { createHash, randomBytes } from 'crypto';

export type SourceRole = 'perso' | 'pro' | 'famille' | 'ignore';

export const SOURCE_ROLES: readonly SourceRole[] = [
    'perso',
    'pro',
    'famille',
    'ignore',
];

/** Rôle d'un événement fusionné : le plus « actif » de ses sources. */
export const ROLE_RANK: Record<SourceRole, number> = {
    pro: 3,
    perso: 2,
    famille: 1,
    ignore: 0,
};

export interface CalendarSource {
    id: string;
    name: string;
    color: string;
    role: SourceRole;
    kind: 'ics' | 'google';
    /** kind 'ics' seulement — secret, jamais journalisé ni renvoyé en clair. */
    url?: string;
    /** kind 'google' seulement ; 'primary' pour l'agenda principal. */
    calendarId?: string;
    enabled: boolean;
    /** Recopiée dans « Unifié » ? (distinct du rôle) */
    copyToUnified: boolean;
    /** Agenda Google apparu après le semis, pas encore ouvert dans l'app. */
    isNew?: true;
}

export interface RenameRule {
    id: string;
    sourceId: string;
    title: string;
    match: {
        title: { equals?: string; contains?: string };
        weekday?: number;
        start?: string;
        location?: string;
    };
}

/** « Ne pas fusionner » : identités (clés d'occurrence) des deux occurrences. */
export interface UnmergePair {
    id: string;
    a: string;
    b: string;
    date: string;
}

/** Nom affiché d'UN événement (pas une règle) : posé depuis l'app, retrouvé
 *  par n'importe laquelle de ses clés d'occurrence, oublié 7 j après sa date. */
export interface EventName {
    id: string;
    keys: string[];
    date: string;
    title: string;
}

export interface SourcesConfig {
    sources: CalendarSource[];
    renames: RenameRule[];
    unmerge: UnmergePair[];
    /** Absent = aucun (anciens fichiers, configs de test). */
    names?: EventName[];
    unified: { enabled: boolean; calendarId: string | null };
}

export interface GoogleCalendarInfo {
    id: string;
    name: string;
    primary: boolean;
    accessRole: string;
    color: string | null;
    /**
     * Agenda « Unifié » d'une instance de Yui, celle-ci ou une autre (dev et
     * prod partagent le compte Google) : jamais semé, ajouté ni lu.
     */
    unified?: boolean;
}

/** Marqueur posé par `create_calendar` (mcp-calendar) dans la description. */
const UNIFIED_MARKER = /\byui:unified\b/i;

/**
 * Un agenda Google est-il un « Unifié » de Yui ? Marqueur `yui:unified` dans
 * sa description, ou nom exactement « Unifié » (accents/casse ignorés) — un
 * « Unifié » créé avant le marqueur n'en a pas.
 */
export function looksUnifiedCalendar(
    name: unknown,
    description: unknown,
): boolean {
    if (typeof description === 'string' && UNIFIED_MARKER.test(description))
        return true;
    if (typeof name !== 'string') return false;
    const n = name.normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase();
    return n === 'unifie';
}

/** Couleurs par défaut d'une source ICS (par index). */
const PALETTE = [
    '#8b5cf6',
    '#0ea5e9',
    '#22c55e',
    '#f59e0b',
    '#ef4444',
    '#ec4899',
    '#14b8a6',
    '#64748b',
];

const HEX = /^#[0-9a-f]{6}$/;
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

function isObj(v: unknown): v is Record<string, unknown> {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

function slug(name: string): string {
    const s = name
        .normalize('NFD')
        .replace(/\p{M}/gu, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40)
        .replace(/-+$/, '');
    return s || 'agenda';
}

function shortHash(s: string, n = 4): string {
    return createHash('sha1').update(s).digest('hex').slice(0, n);
}

/** `webcal://` → `https://` ; sinon http(s) seulement. */
export function normalizeIcsUrl(raw: unknown): string {
    if (typeof raw !== 'string') throw new Error('Lien ICS invalide');
    let s = raw.trim();
    if (/^webcals?:\/\//i.test(s)) s = s.replace(/^webcals?:\/\//i, 'https://');
    let u: URL;
    try {
        u = new URL(s);
    } catch {
        throw new Error('Lien ICS invalide');
    }
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.hostname)
        throw new Error('Lien ICS invalide');
    return s;
}

/** Forme affichable d'une URL secrète : schéma + hôte + `/…`. */
export function maskUrl(url: string): string {
    try {
        const u = new URL(url);
        if (!u.hostname) return '…';
        return `${u.protocol}//${u.host}/…`;
    } catch {
        return '…';
    }
}

function defaultRole(name: string): SourceRole {
    if (/famille/i.test(name)) return 'famille';
    if (/f[ée]ri|num[ée]ros de semaine|scolaire/i.test(name)) return 'ignore';
    if (name.trim() === 'Calendrier') return 'pro';
    return 'perso';
}

function isWeekNumbers(name: string): boolean {
    return /num[ée]ros de semaine/i.test(name);
}

function googleColor(c: string | null | undefined): string | null {
    if (typeof c !== 'string') return null;
    const l = c.toLowerCase();
    return HEX.test(l) ? l : null;
}

/**
 * Une source Google par agenda (sauf « Unifié »), ids déterministes : même
 * liste Google → mêmes ids d'une lecture à l'autre.
 */
export function seedSources(
    google: GoogleCalendarInfo[],
    unifiedId: string | null,
): CalendarSource[] {
    const out: CalendarSource[] = [];
    const used = new Set<string>();
    for (const g of google) {
        if (!g.id || g.id === unifiedId || g.unified) continue;
        let id = slug(g.name || g.id);
        if (used.has(id)) id = `${id}-${shortHash(g.id)}`;
        let n = 2;
        const base = id;
        while (used.has(id)) id = `${base}-${n++}`;
        used.add(id);
        out.push({
            id,
            name: (g.name || g.id).slice(0, 60),
            color: googleColor(g.color) ?? PALETTE[out.length % PALETTE.length],
            role: defaultRole(g.name),
            kind: 'google',
            calendarId: g.primary ? 'primary' : g.id,
            enabled: true,
            copyToUnified: !isWeekNumbers(g.name),
        });
    }
    return out;
}

/** Deux ids Google désignent-ils le même agenda ('primary' = l'agenda principal) ? */
export function sameGoogleCalendar(
    a: string,
    b: string,
    google: GoogleCalendarInfo[] | null,
): boolean {
    if (a === b) return true;
    const primary = google?.find((g) => g.primary)?.id;
    if (!primary) return false;
    const norm = (x: string) => (x === primary ? 'primary' : x);
    return norm(a) === norm(b);
}

interface SourceCtx {
    sources: CalendarSource[];
    google: GoogleCalendarInfo[] | null;
    unifiedId: string | null;
    prev?: CalendarSource;
}

function uniqueId(base: string, taken: Set<string>): string {
    if (!taken.has(base)) return base;
    let n = 2;
    while (taken.has(`${base}-${n}`)) n++;
    return `${base}-${n}`;
}

/**
 * Valide une source (création, ou mise à jour quand `prev` est donné : les
 * champs absents gardent leur valeur, une URL absente ou masquée garde l'URL
 * réelle). Lève une Error au message français, sans jamais l'URL.
 */
export function normalizeSource(raw: unknown, ctx: SourceCtx): CalendarSource {
    if (!isObj(raw)) throw new Error('Source invalide');
    const prev = ctx.prev;
    const body: Record<string, unknown> = prev
        ? { ...(prev as unknown as Record<string, unknown>), ...raw }
        : raw;

    const kind = body.kind;
    if (kind !== 'ics' && kind !== 'google')
        throw new Error('Type de source invalide (ics ou google)');
    if (prev && kind !== prev.kind)
        throw new Error('Type de source non modifiable');

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (name.length < 1 || name.length > 60)
        throw new Error('Nom de source requis (1 à 60 caractères)');

    const role = body.role === undefined ? 'perso' : body.role;
    if (!SOURCE_ROLES.includes(role as SourceRole))
        throw new Error('Rôle invalide (perso, pro, famille ou ignore)');

    for (const f of ['enabled', 'copyToUnified'] as const)
        if (body[f] !== undefined && typeof body[f] !== 'boolean')
            throw new Error(`${f} doit être un booléen`);

    const others = ctx.sources.filter((s) => s.id !== prev?.id);

    let url: string | undefined;
    let calendarId: string | undefined;
    let defaultColor: string | null = null;
    if (kind === 'ics') {
        const sent = (raw as Record<string, unknown>).url;
        if (
            prev?.url &&
            (sent === undefined || sent === null || sent === maskUrl(prev.url))
        )
            url = prev.url;
        else url = normalizeIcsUrl(sent);
    } else {
        const cid =
            typeof body.calendarId === 'string' ? body.calendarId.trim() : '';
        if (!cid) throw new Error('Agenda Google requis');
        if (ctx.unifiedId && sameGoogleCalendar(cid, ctx.unifiedId, ctx.google))
            throw new Error('Agenda Unifié : pas une source');
        let entry: GoogleCalendarInfo | undefined;
        if (ctx.google) {
            entry = ctx.google.find(
                (g) => g.id === cid || (cid === 'primary' && g.primary),
            );
            if (!entry) throw new Error('Agenda Google introuvable');
            if (entry.unified)
                throw new Error('Agenda Unifié : pas une source');
        }
        calendarId = entry?.primary ? 'primary' : cid;
        if (
            others.some(
                (s) =>
                    s.kind === 'google' &&
                    !!s.calendarId &&
                    sameGoogleCalendar(s.calendarId, calendarId!, ctx.google),
            )
        )
            throw new Error('Agenda déjà ajouté');
        defaultColor = googleColor(entry?.color);
    }

    let color: string;
    if (body.color === undefined || body.color === null) {
        color = defaultColor ?? PALETTE[others.length % PALETTE.length];
    } else {
        const c =
            typeof body.color === 'string' ? body.color.toLowerCase() : '';
        if (!HEX.test(c)) throw new Error('Couleur invalide (#rrggbb)');
        color = c;
    }

    const id = prev
        ? prev.id
        : uniqueId(slug(name), new Set(others.map((s) => s.id)));

    const out: CalendarSource = {
        id,
        name,
        color,
        role: role as SourceRole,
        kind,
        enabled: body.enabled !== false,
        copyToUnified: body.copyToUnified !== false,
    };
    if (url !== undefined) out.url = url;
    if (calendarId !== undefined) out.calendarId = calendarId;
    return out;
}

/**
 * Relit une source stockée (id conservé, `isNew` conservé). Lève si
 * l'entrée est invalide — le store l'écarte alors sans la réécrire.
 */
export function normalizeStoredSource(
    raw: unknown,
    ctx: { sources: CalendarSource[]; unifiedId: string | null },
): CalendarSource {
    if (!isObj(raw)) throw new Error('Source invalide');
    const id = raw.id;
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,60}$/.test(id))
        throw new Error('Identifiant de source invalide');
    if (ctx.sources.some((s) => s.id === id))
        throw new Error(`Identifiant de source en double : ${id}`);
    const s = normalizeSource(raw, {
        sources: ctx.sources,
        google: null,
        unifiedId: ctx.unifiedId,
    });
    s.id = id;
    if (raw.isNew === true) s.isNew = true;
    return s;
}

export function sourceFor(
    cfg: SourcesConfig,
    id: string,
): CalendarSource | undefined {
    return cfg.sources.find((s) => s.id === id);
}

function nonEmpty(v: unknown): v is string {
    return typeof v === 'string' && v.trim().length > 0;
}

/** Valide une règle de renommage ; `id` donné = mise à jour (ou relecture). */
export function normalizeRename(
    raw: unknown,
    sources: CalendarSource[],
    id?: string,
): RenameRule {
    if (!isObj(raw)) throw new Error('Règle de renommage invalide');
    const sourceId = raw.sourceId;
    if (typeof sourceId !== 'string' || !sources.some((s) => s.id === sourceId))
        throw new Error('Source inconnue');
    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    if (title.length < 1 || title.length > 120)
        throw new Error('Titre requis (1 à 120 caractères)');

    const m = raw.match;
    if (!isObj(m) || !isObj(m.title))
        throw new Error('Critère de titre requis (equals ou contains)');
    const hasEq = m.title.equals !== undefined;
    const hasCt = m.title.contains !== undefined;
    if (hasEq === hasCt)
        throw new Error('Critère de titre : equals OU contains, un seul');
    const val = hasEq ? m.title.equals : m.title.contains;
    if (!nonEmpty(val))
        throw new Error('Critère de titre vide (equals ou contains)');
    const match: RenameRule['match'] = {
        title: hasEq ? { equals: val.trim() } : { contains: val.trim() },
    };
    if (m.weekday !== undefined) {
        if (
            typeof m.weekday !== 'number' ||
            !Number.isInteger(m.weekday) ||
            m.weekday < 0 ||
            m.weekday > 6
        )
            throw new Error('Jour de la semaine invalide (0 = dimanche … 6)');
        match.weekday = m.weekday;
    }
    if (m.start !== undefined) {
        if (typeof m.start !== 'string' || !HHMM.test(m.start))
            throw new Error('Heure de début invalide (HH:MM)');
        match.start = m.start;
    }
    if (m.location !== undefined) {
        if (!nonEmpty(m.location)) throw new Error('Lieu vide');
        match.location = m.location.trim();
    }
    const ruleId =
        id ??
        (nonEmpty(raw.id) && /^[a-z0-9-]{1,80}$/.test(raw.id)
            ? raw.id
            : `${slug(title)}-${randomBytes(3).toString('hex')}`);
    return { id: ruleId, sourceId, title, match };
}

/** Paire « ne pas fusionner » ; id déterministe (indépendant de l'ordre). */
export function normalizeUnmerge(raw: unknown): UnmergePair {
    if (!isObj(raw)) throw new Error('Paire invalide');
    const { a, b, date } = raw;
    if (!nonEmpty(a) || !nonEmpty(b))
        throw new Error('Deux occurrences requises');
    if (a === b) throw new Error('Deux occurrences différentes requises');
    if (typeof date !== 'string' || !YMD.test(date))
        throw new Error('Date invalide (AAAA-MM-JJ)');
    const [x, y] = [a, b].sort();
    const id = nonEmpty(raw.id) ? raw.id : `um-${shortHash(`${x}|${y}`, 10)}`;
    return { id, a: x, b: y, date };
}

/** Nom affiché d'un événement ; id déterministe (clés triées). */
export function normalizeEventName(raw: unknown): EventName {
    if (!isObj(raw)) throw new Error('Nom invalide');
    const keys = Array.isArray(raw.keys)
        ? [...new Set(raw.keys.filter(nonEmpty).map((k) => k.trim()))]
        : [];
    if (
        keys.length === 0 ||
        keys.length > 10 ||
        keys.some((k) => k.length > 300)
    )
        throw new Error("Clés d'occurrence invalides (1 à 10)");
    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    if (!title || title.length > 120)
        throw new Error('Nom requis (120 caractères au plus)');
    const date = raw.date;
    if (typeof date !== 'string' || !YMD.test(date))
        throw new Error('Date invalide (AAAA-MM-JJ)');
    const sorted = [...keys].sort();
    const id = nonEmpty(raw.id)
        ? raw.id
        : `en-${shortHash(sorted.join('|'), 10)}`;
    return { id, keys: sorted, date, title };
}
