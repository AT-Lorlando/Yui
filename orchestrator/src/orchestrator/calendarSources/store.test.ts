// Persistance des sources d'agenda : data/config/calendar-sources.json.
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { GoogleCalendarInfo } from './model';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-calendar-sources-'));
process.env.YUI_DATA_DIR = tmp;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const store = require('./store');
const file = path.join(tmp, 'config', 'calendar-sources.json');

const g = (id: string, name: string, primary = false): GoogleCalendarInfo => ({
    id,
    name,
    primary,
    accessRole: 'owner',
    color: null,
});
const google = [g('me@gmail.com', 'me@gmail.com', true), g('fam@g', 'Famille')];

// Absent → semis, rien d'écrit
const first = store.readSourcesConfig(google, '2026-11-28');
assert.strictEqual(first.written, false);
assert.ok(!fs.existsSync(file));
assert.deepStrictEqual(
    first.config.sources.map((s: { id: string }) => s.id),
    ['me-gmail-com', 'famille'],
);
assert.deepStrictEqual(first.config.renames, []);
assert.deepStrictEqual(first.config.unmerge, []);
assert.deepStrictEqual(first.config.unified, {
    enabled: false,
    calendarId: null,
});
// Liste Google inconnue → semis vide, toujours rien d'écrit
assert.deepStrictEqual(store.readSourcesConfig(null).config.sources, []);
assert.ok(!fs.existsSync(file));

// Tant que rien n'est écrit, le semis suit la liste Google
const google2 = [...google, g('sport@g', 'Sport')];
const second = store.readSourcesConfig(google2, '2026-11-28');
assert.strictEqual(second.written, false);
assert.strictEqual(second.config.sources.length, 3);
assert.ok(!second.config.sources.some((s: { isNew?: true }) => s.isNew));
assert.ok(!fs.existsSync(file));

// Première modification → fichier écrit (atomique)
const ret = store.mutateSourcesConfig(
    google,
    (cfg: { sources: Array<{ id: string; role: string }> }) => {
        cfg.sources[1].role = 'perso';
        return 'ok';
    },
);
assert.strictEqual(ret, 'ok');
assert.ok(fs.existsSync(file));
assert.ok(!fs.existsSync(`${file}.tmp`));
const after = store.readSourcesConfig(google, '2026-11-28');
assert.strictEqual(after.written, true);
assert.strictEqual(after.config.sources[1].role, 'perso');

// Un nouvel agenda Google apparu → ajouté perso + isNew, et persisté
const withNew = store.readSourcesConfig(google2, '2026-11-28');
const sport = withNew.config.sources.find(
    (s: { calendarId?: string }) => s.calendarId === 'sport@g',
);
assert.ok(sport);
assert.strictEqual(sport.role, 'perso');
assert.strictEqual(sport.isNew, true);
const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
assert.ok(
    onDisk.sources.some(
        (s: { calendarId?: string; isNew?: boolean }) =>
            s.calendarId === 'sport@g' && s.isNew === true,
    ),
);
// Relu : pas ajouté deux fois
assert.strictEqual(
    store
        .readSourcesConfig(google2, '2026-11-28')
        .config.sources.filter(
            (s: { calendarId?: string }) => s.calendarId === 'sport@g',
        ).length,
    1,
);
// L'agenda Unifié n'est jamais ajouté comme source
store.mutateSourcesConfig(
    google2,
    (cfg: { unified: { calendarId: string | null } }) => {
        cfg.unified.calendarId = 'uni@g';
    },
);
const withUni = store.readSourcesConfig(
    [...google2, g('uni@g', 'Unifié')],
    '2026-11-28',
);
assert.ok(
    !withUni.config.sources.some(
        (s: { calendarId?: string }) => s.calendarId === 'uni@g',
    ),
);
// Le primaire (stocké 'primary') n'est pas pris pour un nouvel agenda
assert.strictEqual(
    withUni.config.sources.filter(
        (s: { calendarId?: string }) => s.calendarId === 'primary',
    ).length,
    1,
);
assert.ok(
    !withUni.config.sources.some(
        (s: { calendarId?: string }) => s.calendarId === 'me@gmail.com',
    ),
);

// « Unifié » d'une AUTRE instance (dev/prod partagent le compte Google,
// calendarId inconnu ici) : jamais ajouté comme source, et une source qui
// le désigne déjà par erreur est retirée.
const prodUni: GoogleCalendarInfo = {
    ...g('prod-uni@g', 'Unifié'),
    unified: true,
};
const withProdUni = store.readSourcesConfig(
    [...google2, prodUni],
    '2026-11-28',
);
assert.ok(
    !withProdUni.config.sources.some(
        (s: { calendarId?: string }) => s.calendarId === 'prod-uni@g',
    ),
);
{
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    disk.sources.push({
        id: 'unifie',
        name: 'Unifié',
        kind: 'google',
        calendarId: 'prod-uni@g',
        role: 'perso',
        color: '#8b5cf6',
        enabled: true,
        copyToUnified: true,
        isNew: true,
    });
    fs.writeFileSync(file, JSON.stringify(disk));
    const cleaned = store.readSourcesConfig(
        [...google2, prodUni],
        '2026-11-28',
    );
    assert.ok(
        !cleaned.config.sources.some((s: { id: string }) => s.id === 'unifie'),
    );
    assert.ok(
        !JSON.parse(fs.readFileSync(file, 'utf8')).sources.some(
            (s: { id: string }) => s.id === 'unifie',
        ),
    );
}
// Semis (fichier absent) : un « Unifié » marqué n'est pas semé non plus
{
    const seeded = (require('./model') as typeof import('./model')).seedSources(
        [...google, prodUni],
        null,
    );
    assert.ok(!seeded.some((s) => s.calendarId === 'prod-uni@g'));
}

// Paires « ne pas fusionner » : purgées 7 jours après leur date
// Une source Google supprimée ne revient pas comme « nouvelle » : seuls les
// agendas jamais vus sont ajoutés.
store.mutateSourcesConfig(
    google2,
    (cfg: { sources: Array<{ id: string }> }) => {
        const i = cfg.sources.findIndex((s) => s.id === 'famille');
        assert.ok(i >= 0);
        cfg.sources.splice(i, 1);
    },
);
const afterDelete = store.readSourcesConfig(google2, '2026-11-28');
assert.ok(
    !afterDelete.config.sources.some(
        (s: { calendarId?: string }) => s.calendarId === 'fam@g',
    ),
);
const afterDelete2 = store.readSourcesConfig(
    [...google2, g('club@g', 'Club')],
    '2026-11-28',
);
assert.ok(
    !afterDelete2.config.sources.some(
        (s: { calendarId?: string }) => s.calendarId === 'fam@g',
    ),
);
assert.ok(
    afterDelete2.config.sources.some(
        (s: { calendarId?: string; isNew?: true }) =>
            s.calendarId === 'club@g' && s.isNew,
    ),
);
assert.ok(
    JSON.parse(fs.readFileSync(file, 'utf8')).knownGoogle.includes('fam@g'),
);

store.mutateSourcesConfig(
    google2,
    (cfg: {
        unmerge: Array<{ id: string; a: string; b: string; date: string }>;
    }) => {
        cfg.unmerge.push(
            { id: 'old', a: 'a', b: 'b', date: '2026-11-10' },
            { id: 'recent', a: 'c', b: 'd', date: '2026-11-25' },
        );
    },
);
const purged = store.readSourcesConfig(google2, '2026-11-28');
assert.deepStrictEqual(
    purged.config.unmerge.map((p: { id: string }) => p.id),
    ['recent'],
);

// Noms affichés : persistés, oubliés 7 j après leur date, invalide conservé tel quel
store.mutateSourcesConfig(
    google2,
    (cfg: { names?: Array<Record<string, unknown>> }) => {
        cfg.names = [
            { id: 'en-old', keys: ['k1'], date: '2026-11-10', title: 'Vieux' },
            {
                id: 'en-new',
                keys: ['k2'],
                date: '2026-12-01',
                title: 'Afterwork',
            },
        ];
    },
);
const withNames = store.readSourcesConfig(google2, '2026-11-28');
assert.deepStrictEqual(
    withNames.config.names.map((n: { id: string; title: string }) => [
        n.id,
        n.title,
    ]),
    [['en-new', 'Afterwork']],
);
{
    const rawN = JSON.parse(fs.readFileSync(file, 'utf8'));
    rawN.names.push({ id: 'casse', keys: [], date: 'x', title: '' });
    fs.writeFileSync(file, JSON.stringify(rawN));
    store.mutateSourcesConfig(google2, () => undefined);
    const again = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(again.names.some((n: { id: string }) => n.id === 'casse'));
}

// Entrée de source invalide : ignorée à la lecture, jamais réécrite
const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
raw.sources.push({ id: 'cassee', kind: 'ics', name: 'Cassée', url: 'ftp://x' });
fs.writeFileSync(file, JSON.stringify(raw));
const before = fs.readFileSync(file, 'utf8');
const lenient = store.readSourcesConfig(null, '2026-11-28');
assert.ok(
    !lenient.config.sources.some((s: { id: string }) => s.id === 'cassee'),
);
assert.strictEqual(fs.readFileSync(file, 'utf8'), before);

// JSON cassé → SourcesFileError, fichier intact (ni lu comme vide, ni réécrit)
// Le message ne cite JAMAIS le contenu (Node 22 cite le texte autour de
// l'erreur, qui peut être une URL ICS secrète).
for (const broken of [
    '{"sources": [{"url": https://ics.example/s3cr3t-token.ics}]}',
    'https://ics.example/s3cr3t-token.ics',
    '{"sources": [{"url": "https://ics.example/s3cr3t-token.ics"',
]) {
    fs.writeFileSync(file, broken);
    assert.throws(
        () => store.readSourcesConfig(google2),
        (e: Error) =>
            e instanceof store.SourcesFileError &&
            /illisible/.test(e.message) &&
            !/s3cr3t|ics\.example|https/.test(e.message),
    );
}
fs.writeFileSync(file, '{\n  "sources": []\n  "secret": 1\n}');
assert.throws(
    () => store.readSourcesConfig(google2),
    (e: Error) =>
        /ligne 3, colonne 3/.test(e.message) && !/secret/.test(e.message),
);
fs.writeFileSync(file, '{ pas du json');
assert.throws(
    () => store.readSourcesConfig(google2),
    (e: Error) => e instanceof store.SourcesFileError,
);
assert.throws(
    () => store.mutateSourcesConfig(google2, () => undefined),
    (e: Error) => e instanceof store.SourcesFileError,
);
assert.strictEqual(fs.readFileSync(file, 'utf8'), '{ pas du json');
// Forme inattendue → SourcesFileError aussi
fs.writeFileSync(file, '[1, 2]');
assert.throws(
    () => store.readSourcesConfig(google2),
    (e: Error) => e instanceof store.SourcesFileError,
);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('calendarSources/store.test OK');
