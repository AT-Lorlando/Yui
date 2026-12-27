import type { SourceRole } from './calendarSources/model';
import { getCalendarSources } from './calendarSources/registry';
import { addDays, localYmd } from './schedule/dayPlan';
import { createHash } from 'crypto';
import {
    allowedTokens,
    checkAgainstLexicon,
    lexiconTokens,
} from './proactive/brief/compose';

export interface AgendaEvent {
    id: string;
    title: string;
    date: string; // YYYY-MM-DD (jour de début)
    endDate: string | null; // YYYY-MM-DD dernier jour inclus si multi-jour, sinon null
    start: string | null; // "HH:MM" ou null (journée entière)
    allDay: boolean;
    location: string | null;
    description: string | null; // note/description de l'event (contexte pour le LLM)
    durationMin: number | null; // durée en minutes (events horaires), sinon null
    attendees: string[];
    calendar?: string | null; // nom de l'agenda Google (Famille, Calendrier…)
    meetLink?: string | null; // lien de visio (Google Meet…) si l'event en porte un
    calendarId?: string | null; // id Google de l'agenda
    ruleId?: string | null; // règle Yui qui a créé l'event (yui_rule)
    /** Vue unifiée : noms des sources fusionnées (ordre de la config). */
    sources?: string[];
    /** Vue unifiée : rôle de l'événement (le plus actif de ses sources) ;
     *  absent / null sur l'ancien chemin `get_schedule` (repli par regex). */
    role?: SourceRole | null;
    /** Vue unifiée : clés des occurrences fusionnées (identités stables des
     *  sources). L'id change avec le gagnant de la fusion ; ces clés, non —
     *  le connecteur d'agenda s'en sert pour ne pas annoncer un faux
     *  « nouveau / annulé » quand seul l'id a changé. */
    memberKeys?: string[];
}

/** Nombre de jours (inclus) entre deux dates YYYY-MM-DD ; >= 1. */
function spanDays(start: string, end: string): number {
    const d1 = new Date(start + 'T00:00:00Z').getTime();
    const d2 = new Date(end + 'T00:00:00Z').getTime();
    if (!Number.isFinite(d1) || !Number.isFinite(d2)) return 1;
    return Math.max(1, Math.round((d2 - d1) / 86_400_000) + 1);
}

export type AgendaCategory =
    | 'meeting-pro'
    | 'call'
    | 'afterwork'
    | 'weekend'
    | 'vacation'
    | 'holiday'
    | 'perso'
    | 'autre';

const CATEGORIES: AgendaCategory[] = [
    'meeting-pro',
    'call',
    'afterwork',
    'weekend',
    'vacation',
    'holiday',
    'perso',
    'autre',
];
const DETAILS = ['full', 'normal', 'minimal'] as const;
export type AgendaDetail = (typeof DETAILS)[number];

export interface AgendaItem {
    id: string;
    title: string;
    date: string;
    endDate: string | null; // dernier jour inclus si multi-jour (durée des vacances), sinon null
    durationMin: number | null; // durée en minutes (events horaires), sinon null
    start: string | null;
    allDay: boolean;
    location: string | null;
    category: AgendaCategory;
    categoryLabel: string | null;
    importance: number; // 0-100
    note: string | null;
    detail: AgendaDetail;
    countdown: boolean; // affichage "dans X jours" (événement attendu : fête, anniv, vacances…)
}

export interface AgendaData {
    briefing: string;
    items: AgendaItem[];
    judgedAt: string; // ISO
}

const TAXONOMY_LINE = CATEGORIES.join(' | ');

// ── Catégorisation déterministe ────────────────────────────────────────────────
// Les règles tournent sur le titre + la description repliés (minuscules, sans
// accents) : le LLM ne peut pas contredire un résultat « sûr », il ne tranche
// que les cas incertains (réunion pro / call, ou rien ne colle).

function fold(s: string): string {
    return s
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
}

const HOLIDAY_RE =
    /ferie|assomption|toussaint|\bnoel\b|\b1er mai\b|\b8 mai\b|\b14 juillet\b|\b11 novembre\b|\bpaques\b|ascension|pentecote/;
const VACATION_RE = /\bvacances|\bconges?\b|\bsejour|\bvoyage/;
// Frontière de mot fermante sur « kine » : « Kinéis » (une entreprise) n'est
// pas un rendez-vous chez le kiné.
const PERSO_RE =
    /\bpsy|\bmedecin|\bdentiste|\bkine\b|\bcoiffeur|\bosteo|\bsport|\bveterinaire/;
const AFTERWORK_RE = /afterwork|\bapero|\bsoiree/;
const CALL_RE = /\bcall\b|\bvisio|\bteams\b|\bmeet\b|\bzoom\b/;
const MEETING_RE =
    /\bentretien|\breunion|\bmeeting|\bpoint\b|\bcomite|\bdemo\b|\breview\b/;

// Un participant dont l'adresse n'est pas chez un fournisseur grand public
// signe une réunion professionnelle.
const PERSONAL_MAIL_DOMAINS = new Set([
    'gmail.com',
    'googlemail.com',
    'hotmail.com',
    'hotmail.fr',
    'outlook.com',
    'outlook.fr',
    'live.com',
    'live.fr',
    'yahoo.com',
    'yahoo.fr',
    'icloud.com',
    'me.com',
    'free.fr',
    'orange.fr',
    'wanadoo.fr',
    'sfr.fr',
    'laposte.net',
    'proton.me',
    'protonmail.com',
]);

// Ne s'applique que si l'outil calendrier expose des adresses : aujourd'hui
// `get_schedule` ne remonte que des noms, la règle est donc dormante.
function hasProAttendee(attendees: string[]): boolean {
    return attendees.some((a) => {
        const m = /@([^\s>]+)/.exec(a);
        return m ? !PERSONAL_MAIL_DOMAINS.has(m[1].toLowerCase()) : false;
    });
}

/** Jour de la semaine UTC (0 = dimanche, 6 = samedi) d'une date YYYY-MM-DD. */
function weekday(ymd: string): number {
    return new Date(ymd + 'T00:00:00Z').getUTCDay();
}

export function categorizeEvent(
    e: AgendaEvent,
    _now: Date,
): { category: AgendaCategory; sure: boolean } {
    const text = fold(`${e.title} ${e.description ?? ''}`);
    const days = e.endDate ? spanDays(e.date, e.endDate) : 1;
    const sure = (category: AgendaCategory) => ({ category, sure: true });

    // Un férié est un jour ; un bloc journée entière de plusieurs jours
    // (« Vacances de Noël ») est du temps libre, quel que soit le mot. Un
    // événement horaire étalé sur plusieurs jours n'en est pas un.
    const block = e.allDay && days >= 3;
    if (!block && HOLIDAY_RE.test(text)) return sure('holiday');
    if (block || VACATION_RE.test(text)) return sure('vacation');
    const wd = weekday(e.date);
    if (e.allDay && (wd === 6 || (wd === 0 && days === 1))) {
        return sure('weekend');
    }
    if (PERSO_RE.test(text)) return sure('perso');
    if (AFTERWORK_RE.test(text)) return sure('afterwork');
    if (CALL_RE.test(text)) return sure('call');
    if (MEETING_RE.test(text) || hasProAttendee(e.attendees)) {
        return { category: 'meeting-pro', sure: false };
    }
    return { category: 'autre', sure: false };
}

export type EventMode = 'visio' | 'onsite' | 'unknown';

/** Lieu qui n'en est pas un (texte passé par `fold`). */
export const VISIO_PLACE_RE = /teams|zoom|\bmeet\b|visio|webex|whereby/;
const VISIO_TITLE_RE = /visio|teams/;
const ONSITE_TITLE_RE = /sur site|presentiel/;

/** Visio, sur site ou inconnu — règles déterministes (accents/casse ignorés). */
export function eventMode(e: AgendaEvent): EventMode {
    const title = fold(e.title);
    const loc = fold(e.location ?? '');
    const isUrl = /https?:\/\//.test(loc);
    if (e.meetLink || isUrl || VISIO_PLACE_RE.test(loc)) return 'visio';
    if (VISIO_TITLE_RE.test(title)) return 'visio';
    if (ONSITE_TITLE_RE.test(title)) return 'onsite';
    if (loc && /[\d,]/.test(loc)) return 'onsite';
    if (categorizeEvent(e, new Date()).category === 'perso') return 'onsite';
    return 'unknown';
}

export function buildSecretaryPrompt(
    events: AgendaEvent[],
    now: Date,
): { system: string; user: string } {
    const system =
        'Tu es la secrétaire personnelle de Jérémy. On te donne ses événements ' +
        "d'agenda des deux prochains mois, chacun avec un id. Les faits (titre, date, " +
        "heure, lieu) viennent de l'agenda : tu ne les renvoies pas, tu ANNOTES par id " +
        "les événements qui méritent d'être montrés (ceux des prochains jours, les temps " +
        "forts à venir). Un événement lointain que tu omets n'est pas affiché ; ceux des " +
        "7 prochains jours, les vacances et les fériés sont affichés quoi qu'il arrive.\n" +
        'Pour chaque événement annoté :\n' +
        '- category : UNIQUEMENT pour les événements marqués « catégorie : à choisir », ' +
        `parmi : ${TAXONOMY_LINE} ("autre" si rien ne colle). Pour ceux marqués « fixée », ` +
        'la catégorie est déjà décidée : ne renvoie pas de category (elle serait ignorée).\n' +
        '- importance : entier 0-100 (un call client > un afterwork > un week-end off). ' +
        'Les réunions professionnelles hors de la semaine analysée — la semaine en cours, ' +
        'étendue à la semaine prochaine UNIQUEMENT si on est vendredi, samedi ou dimanche — ' +
        'sont du bruit : importance 20 au plus et detail "minimal".\n' +
        "- note : courte phrase utile de secrétaire, ou null. N'y mets aucun nom, chiffre " +
        'ou lieu absent de l\'événement lui-même (sa description "desc:" compte) — une note ' +
        'qui invente est supprimée.\n' +
        '- detail : "full" (heure+lieu+participants+note), "normal" (heure+lieu), "minimal" (titre+jour).\n' +
        "- countdown : true pour un événement qu'on attend (anniversaire, fête, mariage, " +
        'concert…) ; false pour la routine (rendez-vous, réunion, call).\n' +
        'Rédige aussi un "briefing" de 1-2 phrases, ton de secrétaire, en français, ' +
        'avec les mêmes règles que la note : rien qui ne soit dans les événements.\n' +
        'Réponds STRICTEMENT en JSON, sans texte autour, selon ce schéma :\n' +
        '{"briefing": string, "items": [{"id": string, "category"?: string, ' +
        '"importance": number, "note": string|null, "detail": string, "countdown": boolean}]}';

    const lines = events.map((e) => {
        const span =
            e.endDate && e.endDate !== e.date
                ? ` → ${e.endDate} (${spanDays(e.date, e.endDate)} jours)`
                : '';
        const when = e.allDay ? `${span} (journée)` : ` ${e.start ?? ''}`;
        const rule = categorizeEvent(e, now);
        const category = rule.sure
            ? `${rule.category} (fixée)`
            : `à choisir (suggestion : ${rule.category})`;
        return (
            `- [${e.id}] ${e.title} | ${e.date}${when}` +
            `${e.location ? ` | lieu: ${e.location}` : ''}` +
            `${
                e.attendees.length ? ` | avec: ${e.attendees.join(', ')}` : ''
            }` +
            `${
                e.description ? ` | desc: ${e.description.slice(0, 120)}` : ''
            }` +
            ` | catégorie : ${category}`
        );
    });
    const user =
        `Date/heure actuelle : ${now.toISOString()}\n` +
        `Événements (${events.length}) :\n${lines.join('\n')}`;

    return { system, user };
}

function clampImportance(v: unknown): number {
    const n = Number(v);
    if (!Number.isFinite(n)) return 50;
    return Math.max(0, Math.min(100, Math.round(n)));
}

function normCategory(v: unknown): AgendaCategory {
    return CATEGORIES.includes(v as AgendaCategory)
        ? (v as AgendaCategory)
        : 'autre';
}

function normDetail(v: unknown): AgendaDetail {
    return (DETAILS as readonly string[]).includes(v as string)
        ? (v as AgendaDetail)
        : 'normal';
}

function str(v: unknown): string {
    return typeof v === 'string' ? v : '';
}
function strOrNull(v: unknown): string | null {
    return typeof v === 'string' && v.length > 0 ? v : null;
}

/** Extrait le 1er objet JSON d'un texte LLM (tolère fences / préambule). */
export function extractJson(text: string): unknown {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end === -1 || end < start) return null;
    try {
        return JSON.parse(text.slice(start, end + 1));
    } catch {
        return null;
    }
}

/** Nombres qu'une phrase peut légitimement tirer d'une date YYYY-MM-DD :
 *  année, mois et jour, avec et sans zéro initial (« le 5 juillet »). */
function dateNumbers(ymd: string): string[] {
    const [y, m, d] = ymd.split('-');
    return [y, m, d, String(Number(m)), String(Number(d))].filter(Boolean);
}

/** Chaînes dont les jetons (chiffres, noms propres) sont tolérés dans une
 *  note ou un briefing : les faits des événements eux-mêmes, plus les nombres
 *  qu'on en dérive (heure « 10h », durée « 1h30 », « 15 jours », nombre
 *  d'événements). Tout le reste est une invention. */
function allowedTokensFor(events: AgendaEvent[]): string[] {
    const out: string[] = [];
    for (const e of events) {
        out.push(e.title, ...e.attendees, ...dateNumbers(e.date));
        if (e.location) out.push(e.location);
        if (e.description) out.push(e.description);
        if (e.endDate) {
            out.push(
                ...dateNumbers(e.endDate),
                String(spanDays(e.date, e.endDate)),
            );
        }
        if (e.start) out.push(e.start, ...e.start.split(':'));
        if (e.durationMin != null) {
            out.push(
                String(e.durationMin),
                String(Math.floor(e.durationMin / 60)),
                String(e.durationMin % 60),
            );
        }
    }
    out.push(String(events.length));
    return out;
}

/** Garde anti-invention d'un texte LLM (même règle que le brief composé) :
 *  un chiffre ou un nom propre absent de `allowed` → texte refusé (null).
 *  `allowed` contient des libellés, lus en entier (premier mot compris). */
export function checkText(
    text: string | null,
    allowed: string[],
): string | null {
    if (!text) return null;
    const lexicon = allowedTokens([]); // jours, mois, mots fixes
    for (const t of lexiconTokens(allowed)) lexicon.add(t);
    const res = checkAgainstLexicon(text, lexicon);
    return res.ok && res.text.length > 0 ? res.text : null;
}

/** Un item est reconstruit depuis son événement source ; la réponse du LLM
 *  n'apporte que des annotations. Sans réponse : annotations neutres. */
function buildItem(
    src: AgendaEvent,
    reply: Record<string, unknown> | undefined,
    now: Date,
): AgendaItem {
    const rule = categorizeEvent(src, now);
    let category = rule.category;
    let categoryLabel: string | null = null;
    const rawCategory = reply ? strOrNull(reply.category) : null;
    if (rawCategory && !rule.sure) {
        category = normCategory(rawCategory);
        // Une catégorie libre (hors taxonomie) devient « autre » et sert de libellé.
        if (category === 'autre' && rawCategory !== 'autre') {
            categoryLabel = rawCategory;
        }
    }
    return {
        id: src.id,
        title: src.title,
        date: src.date,
        endDate: src.endDate,
        durationMin: src.durationMin,
        start: src.start,
        allDay: src.allDay,
        location: src.location,
        category,
        categoryLabel,
        importance: reply ? clampImportance(reply.importance) : 50,
        note: reply
            ? checkText(strOrNull(reply.note), allowedTokensFor([src]))
            : null,
        detail: reply ? normDetail(reply.detail) : 'normal',
        // Vacances / fériés se décomptent toujours ; le reste sur avis du LLM.
        countdown:
            reply?.countdown === true ||
            category === 'vacation' ||
            category === 'holiday',
    };
}

// Le LLM sélectionne par omission ce qu'il ne montre pas : un événement absent
// de sa réponse n'est repêché que s'il est proche (il commence dans les
// ABSENT_KEEP_DAYS) ou attendu (vacances, férié) — le reste est tu.
const ABSENT_KEEP_DAYS = 7;

function keepAbsent(src: AgendaEvent, now: Date): boolean {
    const { category } = categorizeEvent(src, now);
    if (category === 'vacation' || category === 'holiday') return true;
    const startMs = new Date(src.date + 'T00:00:00Z').getTime();
    return startMs - now.getTime() <= ABSENT_KEEP_DAYS * 86_400_000;
}

export function parseJudgment(
    llmText: string,
    sourceEvents: AgendaEvent[],
    now: Date,
): AgendaData | null {
    const raw = extractJson(llmText);
    if (!raw || typeof raw !== 'object') return null;
    const o = raw as Record<string, unknown>;
    if (!Array.isArray(o.items)) return null;

    // Réponses indexées par id : un id inconnu de la source est ignoré.
    const replies = new Map<string, Record<string, unknown>>();
    for (const it of o.items as unknown[]) {
        if (isObj(it) && typeof it.id === 'string') replies.set(it.id, it);
    }
    const kept = sourceEvents.filter(
        (src) => replies.has(src.id) || keepAbsent(src, now),
    );
    const items = kept.map((src) => buildItem(src, replies.get(src.id), now));

    return {
        // Le briefing ne peut citer que ce qui est affiché.
        briefing:
            checkText(strOrNull(o.briefing), allowedTokensFor(kept)) ?? '',
        items,
        judgedAt: now.toISOString(),
    };
}

export function eventsHash(events: AgendaEvent[]): string {
    const key = events
        .map(
            (e) =>
                `${e.id}|${e.title}|${e.date}|${e.endDate ?? ''}|${
                    e.start ?? ''
                }|${e.allDay}|${e.location ?? ''}|${
                    e.description ?? ''
                }|${e.attendees.join(',')}`,
        )
        .sort()
        .join('\n');
    return createHash('sha1').update(key).digest('hex');
}

// ── Récupération des événements ────────────────────────────────────────────────

export type CallTool = (
    name: string,
    args?: Record<string, unknown>,
) => Promise<unknown>;

/** Fenêtre de lecture : aujourd'hui → +HORIZON_DAYS, au plus FETCH_MAX_RESULTS
 *  événements — les lecteurs qui comparent deux lectures en tiennent compte. */
export const HORIZON_DAYS = 60;
export const FETCH_MAX_RESULTS = 100;

export function ymd(d: Date): string {
    return d.toISOString().slice(0, 10);
}

function isObj(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null;
}

/** Normalise un événement `get_schedule` ; null si annulé. */
export function toAgendaEvent(
    ev: Record<string, unknown>,
    dayDate: string,
): AgendaEvent | null {
    if (ev.cancelled === true) return null;
    return {
        id: str(ev.id) || `${dayDate}-${str(ev.title)}`,
        title: str(ev.title) || '(Sans titre)',
        date: str(ev.date) || dayDate,
        endDate: strOrNull(ev.end_date),
        start: typeof ev.start === 'string' ? ev.start : null,
        allDay: ev.all_day === true,
        location: strOrNull(ev.location),
        description: strOrNull(ev.note),
        durationMin:
            typeof ev.duration_min === 'number' ? ev.duration_min : null,
        attendees: Array.isArray(ev.attendees)
            ? (ev.attendees as unknown[])
                  .map((a) =>
                      isObj(a)
                          ? str((a as Record<string, unknown>).name)
                          : str(a),
                  )
                  .filter(Boolean)
            : [],
        calendar: strOrNull(ev.calendar),
        meetLink: strOrNull(ev.meet_link),
        calendarId: strOrNull(ev.calendar_id),
        ruleId: strOrNull(ev.yui_rule),
    };
}

// Lectures en échec rendues vides : le `callTool` du moteur rend le texte
// d'erreur MCP (`isError`) au lieu de lever, donc `[]` ne distingue pas une
// panne d'une journée vide. Marque portée par le tableau lui-même (il traverse
// le cache) sans changer le contrat des autres lecteurs.
const failedReads = new WeakSet<AgendaEvent[]>();

/** Vrai si `events` vient d'une réponse illisible de `get_schedule` (texte
 *  d'erreur, null…) — et non d'une fenêtre vide (`{events: []}`). */
export function isAgendaReadFailure(events: AgendaEvent[]): boolean {
    return failedReads.has(events);
}

// Lectures de la vue unifiée : jamais plafonnées à FETCH_MAX_RESULTS (un
// lecteur qui compare deux lectures ne doit pas les croire tronquées).
// La génération des sources au moment de la lecture voyage avec le tableau
// (il traverse le cache) : le connecteur compare des lectures comparables.
const uncappedReads = new WeakMap<AgendaEvent[], string>();

/** Vrai si `events` vient de la vue unifiée (lecture complète, sans plafond). */
export function isUncappedRead(events: AgendaEvent[]): boolean {
    return uncappedReads.has(events);
}

/** Génération des sources de la lecture : celle de la vue unifiée, ou
 *  `'legacy'` pour une lecture `get_schedule`. */
export function readGeneration(events: AgendaEvent[]): string {
    return uncappedReads.get(events) ?? 'legacy';
}

/**
 * Événements aujourd'hui → +60 j : la vue unifiée en mémoire quand elle est
 * prête (sans doublon, titres renommés), sinon `get_schedule` (tout premier
 * lancement, avant la première lecture des sources).
 */
export async function fetchAgendaEvents(
    callTool: CallTool,
    now: Date,
): Promise<AgendaEvent[]> {
    const provider = getCalendarSources();
    if (provider?.ready()) {
        const from = localYmd(now);
        const gen = provider.generation();
        const out = provider.agendaEvents(from, addDays(from, HORIZON_DAYS));
        uncappedReads.set(out, gen);
        return out;
    }
    const startDate = ymd(now);
    const end = new Date(now.getTime() + HORIZON_DAYS * 86_400_000);
    const endDate = ymd(end);

    const res = await callTool('get_schedule', {
        startDate,
        endDate,
        maxResults: FETCH_MAX_RESULTS,
    });
    if (!isObj(res) || !Array.isArray(res.days)) {
        const out: AgendaEvent[] = [];
        // mcp-calendar rend `{events: [], start, end}` pour une fenêtre vide.
        if (!(isObj(res) && Array.isArray(res.events))) failedReads.add(out);
        return out;
    }

    const out: AgendaEvent[] = [];
    for (const day of res.days as Array<Record<string, unknown>>) {
        const events = Array.isArray(day.events) ? day.events : [];
        for (const ev of events as Array<Record<string, unknown>>) {
            const e = toAgendaEvent(ev, str(day.date));
            if (e) out.push(e);
        }
    }
    return out;
}

interface AgendaFetchCache {
    day: string;
    at: number;
    promise: Promise<AgendaEvent[]>;
}

// Une entrée par fonction `callTool` : deux instances (orchestrateur, tests)
// ne partagent jamais une lecture. La WeakMap suit la vie de la fonction.
const fetchCache = new WeakMap<CallTool, AgendaFetchCache>();

/**
 * `fetchAgendaEvents` partagé entre les lecteurs d'un même tick (connecteur
 * `calendar`, journal de situation) : la même promesse est rendue tant que
 * `ttlMs` n'est pas écoulé ET que le jour (borne de départ de la lecture) n'a
 * pas changé. Une lecture en échec n'est pas gardée — le prochain appel
 * retente.
 */
export function fetchAgendaEventsCached(
    callTool: CallTool,
    now: Date,
    ttlMs = 90_000,
): Promise<AgendaEvent[]> {
    const day = ymd(now);
    const at = now.getTime();
    const hit = fetchCache.get(callTool);
    if (hit && hit.day === day && at - hit.at >= 0 && at - hit.at < ttlMs) {
        return hit.promise;
    }
    const promise = fetchAgendaEvents(callTool, now);
    const entry: AgendaFetchCache = { day, at, promise };
    fetchCache.set(callTool, entry);
    promise.catch(() => {
        if (fetchCache.get(callTool) === entry) fetchCache.delete(callTool);
    });
    return promise;
}

// ── Service caché ──────────────────────────────────────────────────────────────

export interface AgendaSecretaryDeps {
    callTool: CallTool;
    complete: (system: string, user: string) => Promise<string>;
    ttlMs?: number;
}

const DEFAULT_TTL_MS = 30 * 60_000;

// Un appel LLM sans borne héritait du timeout du client OpenAI (10 min,
// retries compris) : UN aller-retour accroché gelait la tuile agenda en
// « pending » jusqu'à ~30 min (vécu le 07/09). Au-delà de cette borne, on
// abandonne → le front affiche le repli brut, et on retente au prochain
// rafraîchissement.
const LLM_TIMEOUT_MS = 60_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const t = setTimeout(
            () => reject(new Error(`agenda LLM timeout (${ms} ms)`)),
            ms,
        );
        t.unref?.();
        promise.then(
            (v) => {
                clearTimeout(t);
                resolve(v);
            },
            (e) => {
                clearTimeout(t);
                reject(e);
            },
        );
    });
}

export class AgendaSecretary {
    private cache: { hash: string; data: AgendaData; at: number } | null = null;
    private inflight: Promise<AgendaData | null> | null = null;
    private readonly ttlMs: number;

    constructor(private deps: AgendaSecretaryDeps) {
        this.ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS;
    }

    /**
     * Une analyse est en cours et aucun résultat n'est encore disponible à afficher
     * (premier calcul LLM long). Le front affiche alors un loader plutôt que le repli.
     */
    isPending(): boolean {
        return this.inflight !== null && this.cache === null;
    }

    async getAgenda(now: Date = new Date()): Promise<AgendaData | null> {
        if (this.inflight) return this.inflight;
        this.inflight = this.compute(now).finally(() => {
            this.inflight = null;
        });
        return this.inflight;
    }

    private async compute(now: Date): Promise<AgendaData | null> {
        let events: AgendaEvent[];
        try {
            events = await fetchAgendaEvents(this.deps.callTool, now);
        } catch {
            return null;
        }
        const hash = eventsHash(events);

        if (
            this.cache &&
            this.cache.hash === hash &&
            now.getTime() - this.cache.at < this.ttlMs
        ) {
            return this.cache.data;
        }

        const { system, user } = buildSecretaryPrompt(events, now);
        let data: AgendaData | null;
        try {
            data = parseJudgment(
                await withTimeout(
                    this.deps.complete(system, user),
                    LLM_TIMEOUT_MS,
                ),
                events,
                now,
            );
        } catch {
            return null; // LLM KO ou trop lent → repli brut, pas de cache
        }
        if (!data) return null; // JSON invalide → null, pas de mise en cache

        this.cache = { hash, data, at: now.getTime() };
        return data;
    }
}
