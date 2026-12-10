// Modèle des sources d'agenda : URL ICS, masque, normalisation, semis.
import assert from 'assert';
import {
    CalendarSource,
    GoogleCalendarInfo,
    ROLE_RANK,
    maskUrl,
    normalizeIcsUrl,
    normalizeRename,
    normalizeSource,
    normalizeUnmerge,
    normalizeEventName,
    seedSources,
    sourceFor,
} from './model';

// --- URL ICS ---
assert.strictEqual(
    normalizeIcsUrl('webcal://x.com/a.ics'),
    'https://x.com/a.ics',
);
assert.strictEqual(
    normalizeIcsUrl('  https://x.com/a.ics '),
    'https://x.com/a.ics',
);
assert.strictEqual(normalizeIcsUrl('http://x.com/a.ics'), 'http://x.com/a.ics');
assert.throws(() => normalizeIcsUrl('ftp://x.com/a.ics'), /Lien ICS invalide/);
assert.throws(() => normalizeIcsUrl(''), /Lien ICS invalide/);
assert.throws(() => normalizeIcsUrl(42), /Lien ICS invalide/);
assert.throws(() => normalizeIcsUrl('pas une url'), /Lien ICS invalide/);

const secret =
    'https://outlook.office365.com/owa/calendar/abc/secret-token/calendar.ics';
assert.strictEqual(maskUrl(secret), 'https://outlook.office365.com/…');
assert.ok(!maskUrl(secret).includes('secret-token'));
assert.strictEqual(maskUrl('n importe quoi'), '…');

assert.deepStrictEqual(ROLE_RANK, { pro: 3, perso: 2, famille: 1, ignore: 0 });

// --- Semis ---
const google: GoogleCalendarInfo[] = [
    {
        id: 'rcd.jeremy@gmail.com',
        name: 'rcd.jeremy@gmail.com',
        primary: true,
        accessRole: 'owner',
        color: '#9fe1e7',
    },
    {
        id: 'famille@group.calendar.google.com',
        name: 'Famille',
        primary: false,
        accessRole: 'owner',
        color: '#f83a22',
    },
    {
        id: 'cal@import.calendar.google.com',
        name: 'Calendrier',
        primary: false,
        accessRole: 'reader',
        color: null,
    },
    {
        id: 'fr.french#holiday@group.v.calendar.google.com',
        name: 'Jours fériés en France',
        primary: false,
        accessRole: 'reader',
        color: '#16a765',
    },
    {
        id: 'e_2_fr#weeknum@group.v.calendar.google.com',
        name: 'Numéros de semaine',
        primary: false,
        accessRole: 'reader',
        color: '#42d692',
    },
];
const seed = seedSources(google, null);
assert.deepStrictEqual(
    seed.map((s) => s.role),
    ['perso', 'famille', 'pro', 'ignore', 'ignore'],
);
assert.deepStrictEqual(
    seed.map((s) => s.copyToUnified),
    [true, true, true, true, false],
);
assert.strictEqual(seed[0].calendarId, 'primary');
assert.strictEqual(seed[1].calendarId, 'famille@group.calendar.google.com');
assert.ok(seed.every((s) => s.kind === 'google' && s.enabled));
assert.ok(seed.every((s) => /^#[0-9a-f]{6}$/.test(s.color)));
assert.strictEqual(seed[1].color, '#f83a22');
assert.strictEqual(seed[1].id, 'famille');
assert.ok(seed.every((s) => !s.isNew));
assert.deepStrictEqual(
    seedSources(google, null).map((s) => s.id),
    seed.map((s) => s.id),
);
assert.strictEqual(new Set(seed.map((s) => s.id)).size, seed.length);

// Collision de nom : suffixe déterministe tiré de l'id Google
const twins = seedSources(
    [
        { ...google[1] },
        { ...google[1], id: 'autre-famille@group.calendar.google.com' },
    ],
    null,
);
assert.strictEqual(twins[0].id, 'famille');
assert.match(twins[1].id, /^famille-[0-9a-f]{4}$/);
assert.strictEqual(
    seedSources(
        [
            { ...google[1] },
            { ...google[1], id: 'autre-famille@group.calendar.google.com' },
        ],
        null,
    )[1].id,
    twins[1].id,
);

// L'agenda Unifié n'est jamais semé
const unifiedId = 'unifie@group.calendar.google.com';
const withUnified = seedSources(
    [...google, { ...google[1], id: unifiedId, name: 'Unifié' }],
    unifiedId,
);
assert.strictEqual(withUnified.length, 5);
assert.ok(!withUnified.some((s) => s.calendarId === unifiedId));

// --- normalizeSource ---
const ctx = { sources: seed, google, unifiedId };
const ics = normalizeSource(
    { name: ' Outlook pro ', kind: 'ics', url: secret, role: 'pro' },
    ctx,
);
assert.strictEqual(ics.id, 'outlook-pro');
assert.strictEqual(ics.name, 'Outlook pro');
assert.strictEqual(ics.url, secret);
assert.strictEqual(ics.enabled, true);
assert.strictEqual(ics.copyToUnified, true);
assert.ok(/^#[0-9a-f]{6}$/.test(ics.color));
assert.strictEqual(ics.calendarId, undefined);

// webcal accepté
assert.strictEqual(
    normalizeSource(
        { name: 'W', kind: 'ics', url: 'webcal://h.example/x.ics' },
        ctx,
    ).url,
    'https://h.example/x.ics',
);
assert.throws(
    () => normalizeSource({ name: 'W', kind: 'ics', url: 'ftp://x/y' }, ctx),
    /Lien ICS invalide/,
);

// Mise à jour avec l'URL masquée (l'app n'a que celle-là) → l'URL réelle reste
const withIcs = [...seed, ics];
const upd = normalizeSource(
    {
        name: 'Outlook travail',
        kind: 'ics',
        url: maskUrl(secret),
        role: 'pro',
    },
    { sources: withIcs, google, unifiedId, prev: ics },
);
assert.strictEqual(upd.url, secret);
assert.strictEqual(upd.id, 'outlook-pro');
assert.strictEqual(upd.name, 'Outlook travail');
// URL absente → gardée aussi
assert.strictEqual(
    normalizeSource(
        { name: 'X', kind: 'ics' },
        { sources: withIcs, google, unifiedId, prev: ics },
    ).url,
    secret,
);
// Nouvelle URL → remplacée
assert.strictEqual(
    normalizeSource(
        { name: 'X', kind: 'ics', url: 'https://b.example/n.ics' },
        { sources: withIcs, google, unifiedId, prev: ics },
    ).url,
    'https://b.example/n.ics',
);
// Type non modifiable
assert.throws(
    () =>
        normalizeSource(
            { name: 'X', kind: 'google', calendarId: google[2].id },
            { sources: withIcs, google, unifiedId, prev: ics },
        ),
    /Type de source non modifiable/,
);
// Collision d'id → -2
assert.strictEqual(
    normalizeSource(
        { name: 'Outlook pro', kind: 'ics', url: 'https://c.example/a.ics' },
        { sources: withIcs, google, unifiedId },
    ).id,
    'outlook-pro-2',
);

// Validation du nom, du rôle, de la couleur
assert.throws(() =>
    normalizeSource({ name: '', kind: 'ics', url: secret }, ctx),
);
assert.throws(() =>
    normalizeSource({ name: 'x'.repeat(61), kind: 'ics', url: secret }, ctx),
);
assert.throws(() =>
    normalizeSource({ name: 'X', kind: 'ics', url: secret, role: 'boss' }, ctx),
);
assert.throws(() =>
    normalizeSource({ name: 'X', kind: 'ics', url: secret, color: 'red' }, ctx),
);
assert.throws(() => normalizeSource({ name: 'X', kind: 'carddav' }, ctx));
assert.throws(() => normalizeSource(null, ctx));
assert.strictEqual(
    normalizeSource(
        { name: 'X', kind: 'ics', url: secret, color: '#AABBCC' },
        ctx,
    ).color,
    '#aabbcc',
);
assert.strictEqual(
    normalizeSource(
        { name: 'X', kind: 'ics', url: secret, enabled: false },
        ctx,
    ).enabled,
    false,
);

// Source Google
const noFamily = seed.filter((s) => s.id !== 'famille');
const fam = normalizeSource(
    { name: 'Famille', kind: 'google', calendarId: google[1].id },
    { sources: noFamily, google, unifiedId },
);
assert.strictEqual(fam.color, '#f83a22');
assert.strictEqual(fam.calendarId, google[1].id);
assert.strictEqual(fam.url, undefined);
assert.throws(
    () =>
        normalizeSource(
            { name: 'U', kind: 'google', calendarId: unifiedId },
            { sources: seed, google, unifiedId },
        ),
    /Agenda Unifié : pas une source/,
);
assert.throws(
    () =>
        normalizeSource(
            { name: 'F2', kind: 'google', calendarId: google[1].id },
            ctx,
        ),
    /Agenda déjà ajouté/,
);
assert.throws(
    () =>
        normalizeSource(
            { name: 'F2', kind: 'google', calendarId: 'inconnu@x' },
            ctx,
        ),
    /introuvable/,
);
assert.throws(() =>
    normalizeSource({ name: 'F2', kind: 'google' }, { ...ctx, google: null }),
);
// Liste Google inconnue → pas de vérification d'existence
assert.strictEqual(
    normalizeSource(
        { name: 'F2', kind: 'google', calendarId: 'inconnu@x' },
        { ...ctx, google: null },
    ).calendarId,
    'inconnu@x',
);
// Mise à jour d'une source Google : son propre calendarId n'est pas un doublon
const famUpd = normalizeSource(
    { name: 'Famille !', kind: 'google', calendarId: google[1].id },
    { ...ctx, prev: seed[1] },
);
assert.strictEqual(famUpd.id, 'famille');
assert.strictEqual(famUpd.name, 'Famille !');
// isNew effacé par une mise à jour
assert.strictEqual(
    normalizeSource(
        { name: 'N', kind: 'google', calendarId: google[1].id },
        { ...ctx, prev: { ...seed[1], isNew: true } },
    ).isNew,
    undefined,
);

// sourceFor
const cfg = {
    sources: seed,
    renames: [],
    unmerge: [],
    unified: { enabled: false, calendarId: null },
};
assert.strictEqual(sourceFor(cfg, 'famille')?.name, 'Famille');
assert.strictEqual(sourceFor(cfg, 'zzz'), undefined);

// --- normalizeRename ---
const sources: CalendarSource[] = withIcs;
const rn = normalizeRename(
    {
        sourceId: 'outlook-pro',
        title: ' Point Airbus ',
        match: {
            title: { equals: 'Événement pro' },
            weekday: 1,
            start: '09:30',
            location: 'Teams',
        },
    },
    sources,
);
assert.strictEqual(rn.title, 'Point Airbus');
assert.strictEqual(rn.sourceId, 'outlook-pro');
assert.deepStrictEqual(rn.match, {
    title: { equals: 'Événement pro' },
    weekday: 1,
    start: '09:30',
    location: 'Teams',
});
assert.ok(rn.id.length > 0);
assert.strictEqual(
    normalizeRename(
        {
            sourceId: 'outlook-pro',
            title: 'T',
            match: { title: { contains: 'pro' } },
        },
        sources,
        'r-fixe',
    ).id,
    'r-fixe',
);
const bad = (raw: unknown, re: RegExp) =>
    assert.throws(() => normalizeRename(raw, sources), re);
const okMatch = { title: { contains: 'x' } };
bad({ sourceId: 'zzz', title: 'T', match: okMatch }, /[Ss]ource/);
bad({ sourceId: 'outlook-pro', title: '', match: okMatch }, /[Tt]itre/);
bad(
    { sourceId: 'outlook-pro', title: 'x'.repeat(121), match: okMatch },
    /[Tt]itre/,
);
bad(
    { sourceId: 'outlook-pro', title: 'T', match: { title: {} } },
    /equals|contains|titre/i,
);
bad(
    {
        sourceId: 'outlook-pro',
        title: 'T',
        match: { title: { equals: 'a', contains: 'b' } },
    },
    /equals|contains|titre/i,
);
bad(
    { sourceId: 'outlook-pro', title: 'T', match: { title: { equals: ' ' } } },
    /equals|contains|titre/i,
);
bad(
    { sourceId: 'outlook-pro', title: 'T', match: { ...okMatch, weekday: 7 } },
    /[Jj]our/,
);
bad(
    { sourceId: 'outlook-pro', title: 'T', match: { ...okMatch, start: '9h' } },
    /[Hh]eure/,
);
bad(
    {
        sourceId: 'outlook-pro',
        title: 'T',
        match: { ...okMatch, location: '' },
    },
    /[Ll]ieu/,
);
bad({ sourceId: 'outlook-pro', title: 'T' }, /./);

// --- normalizeUnmerge ---
const um = normalizeUnmerge({
    a: 'g:perso:1',
    b: 'ics:pro:U:20261203',
    date: '2026-12-03',
});
assert.strictEqual(um.a, 'g:perso:1');
assert.strictEqual(um.date, '2026-12-03');
assert.ok(um.id.length > 0);
assert.throws(() => normalizeUnmerge({ a: 'x', b: 'x', date: '2026-12-03' }));
assert.throws(() => normalizeUnmerge({ a: 'x', b: 'y', date: '03/12' }));
assert.throws(() => normalizeUnmerge({ a: '', b: 'y', date: '2026-12-03' }));
// L'identité ne dépend pas de l'ordre
assert.strictEqual(
    normalizeUnmerge({ a: 'b', b: 'a', date: '2026-12-03' }).id,
    normalizeUnmerge({ a: 'a', b: 'b', date: '2026-12-03' }).id,
);

// Nom affiché : clés dédoublonnées et triées, id stable, titre borné
{
    const a = normalizeEventName({
        keys: ['ics:pro:B', 'g:perso:A', 'ics:pro:B'],
        date: '2026-12-11',
        title: '  Afterwork  ',
    });
    assert.deepStrictEqual(a.keys, ['g:perso:A', 'ics:pro:B']);
    assert.strictEqual(a.title, 'Afterwork');
    assert.match(a.id, /^en-/);
    assert.strictEqual(
        normalizeEventName({
            keys: ['ics:pro:B', 'g:perso:A'],
            date: '2026-12-11',
            title: 'X',
        }).id,
        a.id,
    );
    assert.throws(() =>
        normalizeEventName({ keys: [], date: '2026-12-11', title: 'X' }),
    );
    assert.throws(() =>
        normalizeEventName({ keys: ['a'], date: '2026-12-11', title: ' ' }),
    );
    assert.throws(() =>
        normalizeEventName({ keys: ['a'], date: '11/12', title: 'X' }),
    );
    assert.throws(() =>
        normalizeEventName({
            keys: ['a'],
            date: '2026-12-11',
            title: 'x'.repeat(121),
        }),
    );
}

console.log('calendarSources/model.test OK');
