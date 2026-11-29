// Lecture d'un flux ICS en occurrences (pur). node-ical fait l'analyse ; ce
// module corrige ce qu'il fait mal pour nous :
//  - fuseaux Windows d'Outlook (« Romance Standard Time ») et « Customized
//    Time Zone » (traduit depuis son bloc VTIMEZONE, sinon Paris) traduits
//    AVANT l'analyse — node-ical devinerait sinon le fuseau du serveur ;
//  - heures flottantes (ni TZID ni Z) = Europe/Paris ;
//  - récurrences développées sur l'heure MURALE : la règle tourne sur des
//    dates « fausses UTC » dont les composantes sont l'heure locale du DTSTART
//    dans son fuseau, puis chaque instance est reconvertie en instant. L'arith-
//    métique UTC de rrule décale sinon d'une heure à chaque changement d'heure ;
//  - EXDATE et RECURRENCE-ID comparés sur l'heure murale (les clés de node-ical
//    sont des dates UTC, fausses pour un événement à 00:30 Paris).

import { createHash } from 'crypto';
import * as ical from 'node-ical';
import type { Options, RRule } from 'rrule';
import type { SourceOccurrence } from './occurrence';

const PARIS = 'Europe/Paris';
const DAY_MS = 86_400_000;
/** Occurrences gardées par source (les plus proches). */
const MAX_OCCURRENCES = 3000;
/** Instances développées par série au plus (garde-fou FREQ=SECONDLY…). */
const MAX_INSTANCES_PER_SERIES = 4000;

/** Noms de fuseaux Windows (Outlook / Exchange) → IANA. */
export const WINDOWS_ZONES: Record<string, string> = {
    'Romance Standard Time': 'Europe/Paris',
    'W. Europe Standard Time': 'Europe/Berlin',
    'Central Europe Standard Time': 'Europe/Budapest',
    'Central European Standard Time': 'Europe/Warsaw',
    'GMT Standard Time': 'Europe/London',
    'Greenwich Standard Time': 'Atlantic/Reykjavik',
    'E. Europe Standard Time': 'Europe/Chisinau',
    'FLE Standard Time': 'Europe/Kiev',
    'GTB Standard Time': 'Europe/Bucharest',
    'Turkey Standard Time': 'Europe/Istanbul',
    'Russian Standard Time': 'Europe/Moscow',
    'Morocco Standard Time': 'Africa/Casablanca',
    'W. Central Africa Standard Time': 'Africa/Lagos',
    'South Africa Standard Time': 'Africa/Johannesburg',
    'Israel Standard Time': 'Asia/Jerusalem',
    'Arabian Standard Time': 'Asia/Dubai',
    'India Standard Time': 'Asia/Kolkata',
    'China Standard Time': 'Asia/Shanghai',
    'Singapore Standard Time': 'Asia/Singapore',
    'Tokyo Standard Time': 'Asia/Tokyo',
    'AUS Eastern Standard Time': 'Australia/Sydney',
    'Eastern Standard Time': 'America/New_York',
    'Central Standard Time': 'America/Chicago',
    'Mountain Standard Time': 'America/Denver',
    'Pacific Standard Time': 'America/Los_Angeles',
    'Atlantic Standard Time': 'America/Halifax',
    'E. South America Standard Time': 'America/Sao_Paulo',
    'SA Pacific Standard Time': 'America/Bogota',
    UTC: 'UTC',
    'Coordinated Universal Time': 'UTC',
};

// ── Heures murales ──────────────────────────────────────────────────────────

interface Wall {
    y: number;
    mo: number;
    d: number;
    h: number;
    mi: number;
    s: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
    let f = formatters.get(tz);
    if (!f) {
        f = new Intl.DateTimeFormat('en-CA', {
            timeZone: tz,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hourCycle: 'h23',
        });
        formatters.set(tz, f);
    }
    return f;
}

function validTz(tz: unknown): string | null {
    if (typeof tz !== 'string' || !tz) return null;
    try {
        formatter(tz);
        return tz;
    } catch {
        return null;
    }
}

function wallOf(ms: number, tz: string): Wall {
    const p: Record<string, number> = {};
    for (const part of formatter(tz).formatToParts(new Date(ms)))
        if (part.type !== 'literal') p[part.type] = Number(part.value);
    return {
        y: p.year,
        mo: p.month,
        d: p.day,
        h: p.hour === 24 ? 0 : p.hour,
        mi: p.minute,
        s: p.second,
    };
}

function wallUtc(w: Wall): number {
    return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
}

/** Instant de l'heure murale `w` dans `tz`. */
function instantOf(w: Wall, tz: string): number {
    const guess = wallUtc(w);
    const off1 = wallUtc(wallOf(guess, tz)) - guess;
    let t = guess - off1;
    const off2 = wallUtc(wallOf(t, tz)) - t;
    if (off2 !== off1) t = guess - off2;
    return t;
}

/** Composantes « fausses UTC » d'une date de rrule. */
function utcWall(d: Date): Wall {
    return {
        y: d.getUTCFullYear(),
        mo: d.getUTCMonth() + 1,
        d: d.getUTCDate(),
        h: d.getUTCHours(),
        mi: d.getUTCMinutes(),
        s: d.getUTCSeconds(),
    };
}

/** node-ical construit les dates « journée entière » en heure locale du process. */
function localWall(d: Date): Wall {
    return {
        y: d.getFullYear(),
        mo: d.getMonth() + 1,
        d: d.getDate(),
        h: 0,
        mi: 0,
        s: 0,
    };
}

const p2 = (n: number) => String(n).padStart(2, '0');
const ymdOf = (w: Wall) => `${w.y}-${p2(w.mo)}-${p2(w.d)}`;
const compactDay = (w: Wall) => `${w.y}${p2(w.mo)}${p2(w.d)}`;
const compactTime = (w: Wall) => `${compactDay(w)}T${p2(w.h)}${p2(w.mi)}`;

function addDaysYmd(ymd: string, n: number): string {
    const d = new Date(`${ymd}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}

function daysBetween(a: string, b: string): number {
    return Math.round(
        (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS,
    );
}

// ── Pré-traitement du texte ─────────────────────────────────────────────────

const DATE_PROPS = /^(DTSTART|DTEND|EXDATE|RECURRENCE-ID)([;:])/i;

/** Table Windows → IANA de node-ical (plus complète que la nôtre), si lisible. */
let nodeIcalZones: Record<string, { iana?: string[] }> | null | undefined;
function nodeIcalWindowsZone(name: string): string | null {
    if (nodeIcalZones === undefined) {
        try {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            nodeIcalZones = require('node-ical/windowsZones.json');
        } catch {
            nodeIcalZones = null;
        }
    }
    const iana = nodeIcalZones?.[name]?.iana?.[0];
    return validTz(iana);
}

/** Décalages (minutes) d'un bloc VTIMEZONE : heure d'hiver, heure d'été. */
interface ZoneOffsets {
    std: number | null;
    dst: number | null;
}

function offsetMin(v: string): number | null {
    const m = /^([+-])(\d\d)(\d\d)(\d\d)?$/.exec(v.trim());
    if (!m) return null;
    const n = Number(m[2]) * 60 + Number(m[3]);
    return m[1] === '-' ? -n : n;
}

/** Blocs VTIMEZONE du flux : TZID → décalages STANDARD / DAYLIGHT (le dernier lu). */
function vtimezones(lines: string[]): Map<string, ZoneOffsets> {
    const out = new Map<string, ZoneOffsets>();
    let tzid: string | null = null;
    let cur: ZoneOffsets | null = null;
    let part: 'std' | 'dst' | null = null;
    for (const line of lines) {
        if (/^BEGIN:VTIMEZONE\s*$/i.test(line)) {
            cur = { std: null, dst: null };
            tzid = null;
        } else if (/^END:VTIMEZONE\s*$/i.test(line)) {
            if (cur && tzid) out.set(tzid, cur);
            cur = null;
        } else if (cur) {
            if (/^BEGIN:STANDARD\s*$/i.test(line)) part = 'std';
            else if (/^BEGIN:DAYLIGHT\s*$/i.test(line)) part = 'dst';
            else if (/^END:(STANDARD|DAYLIGHT)\s*$/i.test(line)) part = null;
            else {
                const id = /^TZID[^:]*:(.*)$/i.exec(line);
                if (id && !part) tzid = id[1].trim().replace(/^"(.*)"$/, '$1');
                const off = /^TZOFFSETTO[^:]*:(.*)$/i.exec(line);
                if (off && part) cur[part] = offsetMin(off[1]);
            }
        }
    }
    return out;
}

/** Fuseaux à heure d'été, par (hiver, été) en minutes : mêmes règles de bascule. */
const DST_ZONES: Record<string, string> = {
    '60,120': 'Europe/Paris',
    '0,60': 'Europe/London',
    '120,180': 'Europe/Helsinki',
    '-300,-240': 'America/New_York',
    '-360,-300': 'America/Chicago',
    '-420,-360': 'America/Denver',
    '-480,-420': 'America/Los_Angeles',
    '-240,-180': 'America/Halifax',
    '-210,-150': 'America/St_Johns',
    '600,660': 'Australia/Sydney',
    '570,630': 'Australia/Adelaide',
    '720,780': 'Pacific/Auckland',
};

/** Décalages fixes non entiers (les entiers passent par Etc/GMT±N). */
const FIXED_ZONES: Record<number, string> = {
    330: 'Asia/Kolkata',
    345: 'Asia/Kathmandu',
    270: 'Asia/Kabul',
    210: 'Asia/Tehran',
    390: 'Asia/Yangon',
    570: 'Australia/Darwin',
    525: 'Australia/Eucla',
};

/** IANA équivalent d'un bloc VTIMEZONE ; null si rien de sûr. */
function zoneFromOffsets(z: ZoneOffsets): string | null {
    const std = z.std ?? z.dst;
    if (std === null) return null;
    if (z.dst !== null && z.std !== null && z.dst !== z.std)
        return DST_ZONES[`${z.std},${z.dst}`] ?? null;
    if (std === 0) return 'UTC';
    if (std % 60 === 0) {
        const h = std / 60;
        // Etc/GMT a le signe inversé : Etc/GMT-9 = UTC+9.
        return validTz(`Etc/GMT${h > 0 ? '-' : '+'}${Math.abs(h)}`);
    }
    return FIXED_ZONES[std] ?? null;
}

/**
 * Fuseau IANA pour un TZID du flux, indépendant du fuseau du process : table
 * Windows, IANA valide, table Windows de node-ical, bloc VTIMEZONE (Outlook
 * « Customized Time Zone », `tzone://Microsoft/Custom`), décalage « (UTC+01:00)
 * … » laissé à node-ical, sinon Paris. null = garder le TZID tel quel.
 */
function resolveTzid(
    name: string,
    zones: Map<string, ZoneOffsets>,
): string | null {
    const n = name.trim();
    const win = WINDOWS_ZONES[n];
    if (win) return win;
    if (validTz(n)) return null;
    const ical = nodeIcalWindowsZone(n);
    if (ical) return ical;
    const z = zones.get(n);
    const fromBlock = z ? zoneFromOffsets(z) : null;
    if (fromBlock) return fromBlock;
    if (!z && /^\(UTC[+-]\d\d:?\d\d\)/i.test(n)) return null;
    return PARIS;
}

function prepare(text: string): string {
    // Dépliage RFC 5545 §3.1 : CRLF suivi d'UN blanc.
    const lines = text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
    const zones = vtimezones(lines);
    let inEvent = false;
    return lines
        .map((raw) => {
            let line = raw.replace(
                // `tzone://Microsoft/Custom` contient « : » (séparateur de valeur).
                /;TZID=("?)(tzone:\/\/[^";:]*|[^";:]+)\1(?=[;:])/gi,
                (m, _q: string, name: string) => {
                    const iana = resolveTzid(name, zones);
                    return iana ? `;TZID=${iana}` : m;
                },
            );
            if (/^BEGIN:VEVENT\s*$/i.test(line)) inEvent = true;
            else if (/^END:VEVENT\s*$/i.test(line)) inEvent = false;
            else if (inEvent && DATE_PROPS.test(line)) {
                const m = /^([^:"]*(?:"[^"]*"[^:"]*)*):(.*)$/.exec(line);
                if (
                    m &&
                    !/;TZID=/i.test(m[1]) &&
                    !/VALUE=DATE(?!-)/i.test(m[1]) &&
                    /^\d{8}T\d{6}(,\d{8}T\d{6})*$/.test(m[2].trim())
                )
                    line = `${m[1]};TZID=${PARIS}:${m[2]}`;
            }
            return line;
        })
        .join('\r\n');
}

// ── Valeurs ─────────────────────────────────────────────────────────────────

type Any = Record<string, unknown>;

function textOf(v: unknown): string {
    if (Array.isArray(v)) return textOf(v[0]);
    if (typeof v === 'string') return v;
    if (v && typeof v === 'object' && typeof (v as Any).val === 'string')
        return (v as Any).val as string;
    return '';
}

function plain(v: unknown, max: number): string | null {
    const s = textOf(v)
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .trim();
    return s ? s.slice(0, max) : null;
}

const MEET =
    /https:\/\/(?:teams\.microsoft\.com|teams\.live\.com|meet\.google\.com|[\w-]+\.zoom\.us|zoom\.us)\/[^\s<>"')]+/i;

function meetLinkOf(ev: Any): string | null {
    for (const v of [ev.location, ev.description, ev.url]) {
        const m = MEET.exec(textOf(v));
        if (m) return m[0];
    }
    return null;
}

function attendeesOf(ev: Any): string[] {
    const raw = ev.attendee;
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const out: string[] = [];
    for (const a of list) {
        let name = '';
        if (typeof a === 'string') name = a;
        else if (a && typeof a === 'object') {
            const cn = ((a as Any).params as Any | undefined)?.CN;
            name = typeof cn === 'string' && cn ? cn : textOf(a);
        }
        name = name
            .replace(/^mailto:/i, '')
            .replace(/^"(.*)"$/, '$1')
            .trim();
        if (name) out.push(name);
    }
    return out.slice(0, 8);
}

function isCancelled(ev: Any): boolean {
    return textOf(ev.status).toUpperCase() === 'CANCELLED';
}

function isDate(v: unknown): v is Date & { tz?: string; dateOnly?: boolean } {
    return v instanceof Date && Number.isFinite(v.getTime());
}

function tzOf(d: { tz?: string }): string {
    return validTz(d.tz) ?? PARIS;
}

// ── Occurrences ─────────────────────────────────────────────────────────────

interface Ctx {
    sourceId: string;
    uid: string;
}

/** Occurrence horaire commençant à l'instant `startMs`. */
function timedOcc(
    ctx: Ctx,
    ev: Any,
    startMs: number,
    durationMin: number,
    origKey: string,
    fallback?: Any,
): SourceOccurrence {
    const w = wallOf(startMs, PARIS);
    return {
        ...common(ctx, ev, origKey, fallback),
        date: ymdOf(w),
        endDate: null,
        start: `${p2(w.h)}:${p2(w.mi)}`,
        durationMin,
        allDay: false,
    };
}

function dayOcc(
    ctx: Ctx,
    ev: Any,
    date: string,
    spanDays: number,
    origKey: string,
    fallback?: Any,
): SourceOccurrence {
    return {
        ...common(ctx, ev, origKey, fallback),
        date,
        endDate: spanDays > 1 ? addDaysYmd(date, spanDays - 1) : null,
        start: null,
        durationMin: null,
        allDay: true,
    };
}

function common(ctx: Ctx, ev: Any, origKey: string, fallback?: Any) {
    const pick = (k: string) =>
        textOf(ev[k]) ? ev : fallback && textOf(fallback[k]) ? fallback : ev;
    return {
        // Pas de début d'origine (événement unique) : l'UID seul, pour qu'un
        // déplacement garde la même identité (comme un eventId Google).
        key: origKey
            ? `ics:${ctx.sourceId}:${ctx.uid}:${origKey}`
            : `ics:${ctx.sourceId}:${ctx.uid}`,
        sourceId: ctx.sourceId,
        eventId: null,
        title: textOf(pick('summary').summary).trim() || '(Sans titre)',
        location: plain(pick('location').location, 500),
        description: plain(pick('description').description, 2000),
        attendees: attendeesOf(ev),
        meetLink: meetLinkOf(ev) ?? (fallback ? meetLinkOf(fallback) : null),
        ruleId: null,
        yuiInstance: null,
        yuiUnified: false,
    };
}

function durationMinOf(ev: Any): number {
    const s = ev.start as Date;
    const e = isDate(ev.end) ? ev.end : s;
    return Math.max(0, Math.round((e.getTime() - s.getTime()) / 60000));
}

function spanDaysOf(ev: Any): number {
    const date = ymdOf(localWall(ev.start as Date));
    if (!isDate(ev.end)) return 1;
    return Math.max(1, daysBetween(date, ymdOf(localWall(ev.end))));
}

/**
 * Événement non récurrent (ou modification orpheline). Identité : l'UID seul
 * pour un événement unique (un déplacement la garde) ; UID + début d'origine
 * pour une modification orpheline (même clé que l'instance qu'elle remplace).
 */
function single(ctx: Ctx, ev: Any): SourceOccurrence {
    const start = ev.start as Date & { tz?: string };
    const allDay = ev.datetype === 'date';
    const rid = isDate(ev.recurrenceid) ? ev.recurrenceid : null;
    if (allDay) {
        const date = ymdOf(localWall(start));
        const orig = rid
            ? compactDay(
                  rid.dateOnly
                      ? localWall(rid)
                      : wallOf(rid.getTime(), tzOf(rid)),
              )
            : '';
        return dayOcc(ctx, ev, date, spanDaysOf(ev), orig);
    }
    const orig = rid ? compactTime(wallOf(rid.getTime(), PARIS)) : '';
    return timedOcc(ctx, ev, start.getTime(), durationMinOf(ev), orig);
}

/** Série récurrente : instances développées sur l'heure murale du DTSTART. */
function series(
    ctx: Ctx,
    ev: Any,
    winFrom: string,
    winTo: string,
): SourceOccurrence[] {
    const rule = ev.rrule as RRule;
    const start = ev.start as Date & { tz?: string };
    const allDay = ev.datetype === 'date';
    const tz = allDay ? 'UTC' : tzOf(start);
    const startWall = allDay ? localWall(start) : wallOf(start.getTime(), tz);
    const durationMin = allDay ? 0 : durationMinOf(ev);
    const span = allDay ? spanDaysOf(ev) : Math.ceil(durationMin / 1440);

    const opts: Partial<Options> = { ...rule.origOptions };
    delete opts.tzid;
    opts.dtstart = new Date(wallUtc(startWall));
    if (isDate(opts.until) && !allDay)
        opts.until = new Date(wallUtc(wallOf(opts.until.getTime(), tz)));
    const RR = rule.constructor as new (o: Partial<Options>) => RRule;
    const rr = new RR(opts);

    const after = new Date(
        Date.parse(`${winFrom}T00:00:00Z`) - (1 + span) * DAY_MS,
    );
    const before = new Date(Date.parse(`${winTo}T23:59:59Z`) + DAY_MS);
    const dates = rr.between(
        after,
        before,
        true,
        (_d, i) => i < MAX_INSTANCES_PER_SERIES,
    );

    // Instances indexées par heure murale (fuseau du DTSTART).
    const inst = new Map<string, Wall>();
    for (const d of dates) {
        const w = utcWall(d);
        inst.set(allDay ? compactDay(w) : compactTime(w), w);
    }
    const drop = (w: Wall, dateOnly: boolean) => {
        const exact = allDay || dateOnly ? compactDay(w) : compactTime(w);
        if (inst.delete(exact)) return;
        const day = compactDay(w);
        for (const k of [...inst.keys()]) if (k.startsWith(day)) inst.delete(k);
    };
    const wallIn = (d: Date & { dateOnly?: boolean }) =>
        d.dateOnly || allDay ? localWall(d) : wallOf(d.getTime(), tz);

    const exdate = ev.exdate as Record<string, unknown> | undefined;
    for (const ex of Object.values(exdate ?? {}))
        if (isDate(ex)) drop(wallIn(ex), !!ex.dateOnly);

    const out: SourceOccurrence[] = [];
    const recurrences = ev.recurrences as Record<string, Any> | undefined;
    for (const r of Object.values(recurrences ?? {})) {
        const rid = r.recurrenceid;
        if (!isDate(rid)) continue;
        const ridWall = wallIn(rid);
        drop(ridWall, !!rid.dateOnly);
        if (isCancelled(r) || !isDate(r.start)) continue;
        try {
            if (r.datetype === 'date' || allDay) {
                const date = ymdOf(localWall(r.start));
                out.push(
                    dayOcc(
                        ctx,
                        r,
                        date,
                        r.datetype === 'date' ? spanDaysOf(r) : 1,
                        compactDay(ridWall),
                        ev,
                    ),
                );
            } else {
                const origMs = instantOf(ridWall, tz);
                out.push(
                    timedOcc(
                        ctx,
                        r,
                        r.start.getTime(),
                        durationMinOf(r),
                        compactTime(wallOf(origMs, PARIS)),
                        ev,
                    ),
                );
            }
        } catch {
            // Modification illisible : ignorée, la série reste lue.
        }
    }

    for (const w of inst.values()) {
        if (allDay) {
            out.push(dayOcc(ctx, ev, ymdOf(w), span, compactDay(w)));
        } else {
            const ms = instantOf(w, tz);
            out.push(
                timedOcc(
                    ctx,
                    ev,
                    ms,
                    durationMin,
                    compactTime(wallOf(ms, PARIS)),
                ),
            );
        }
    }
    return out;
}

function lastDay(o: SourceOccurrence): string {
    if (o.allDay) return o.endDate ?? o.date;
    if (!o.start || !o.durationMin) return o.date;
    const [h, m] = o.start.split(':').map(Number);
    const extra = Math.floor((h * 60 + m + o.durationMin - 1) / 1440);
    return addDaysYmd(o.date, extra);
}

/**
 * Occurrences du flux recouvrant [from, to] (YYYY-MM-DD, heure de Paris),
 * triées, au plus 3000. Lève `ICS illisible` sur un texte qui n'est pas un
 * agenda.
 */
export function parseIcs(
    text: string,
    sourceId: string,
    from: string,
    to: string,
): SourceOccurrence[] {
    if (typeof text !== 'string' || !/BEGIN:VCALENDAR/i.test(text))
        throw new Error('ICS illisible');
    let data: Record<string, unknown>;
    try {
        data = ical.sync.parseICS(prepare(text)) as Record<string, unknown>;
    } catch {
        throw new Error('ICS illisible');
    }

    const all: SourceOccurrence[] = [];
    for (const comp of Object.values(data)) {
        if (!comp || typeof comp !== 'object') continue;
        const ev = comp as Any;
        if (ev.type !== 'VEVENT' || !isDate(ev.start)) continue;
        if (isCancelled(ev)) continue;
        const uid =
            textOf(ev.uid).trim() ||
            `sans-uid-${createHash('sha1')
                .update(`${textOf(ev.summary)}|${(ev.start as Date).getTime()}`)
                .digest('hex')
                .slice(0, 12)}`;
        const ctx = { sourceId, uid };
        try {
            if (ev.rrule && typeof ev.rrule === 'object')
                all.push(...series(ctx, ev, from, to));
            else all.push(single(ctx, ev));
        } catch {
            // Un événement illisible n'empêche pas de lire les autres.
        }
    }

    const kept = all.filter((o) => o.date <= to && lastDay(o) >= from);
    kept.sort(
        (a, b) =>
            a.date.localeCompare(b.date) ||
            (a.start ?? '').localeCompare(b.start ?? '') ||
            a.key.localeCompare(b.key),
    );
    return kept.slice(0, MAX_OCCURRENCES);
}
