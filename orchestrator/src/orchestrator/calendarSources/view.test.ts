import assert from 'assert';
import type { SourcesConfig } from './model';
import { buildView, unifiedToAgendaEvent } from './view';
import { occ, src } from './testUtil';

const cfg = (p: Partial<SourcesConfig> = {}): SourcesConfig => ({
    sources: p.sources ?? [
        src('perso', {
            kind: 'google',
            calendarId: 'primary',
            name: 'Perso',
            role: 'perso',
        }),
        src('outlook-pro', { name: 'Outlook pro', role: 'pro' }),
        src('off', { enabled: false }),
        src('unifie', { kind: 'google', calendarId: 'unified@group' }),
    ],
    renames: p.renames ?? [],
    unmerge: p.unmerge ?? [],
    names: p.names ?? [],
    unified: p.unified ?? { enabled: true, calendarId: 'unified@group' },
});

const FROM = '2026-11-29';
const TO = '2027-03-01';

// instances : étrangère écartée, la nôtre et sans instance gardées
{
    const snaps = {
        perso: [
            occ({
                sourceId: 'perso',
                title: 'Mien',
                yuiInstance: 'prod',
                start: '08:00',
            }),
            occ({
                sourceId: 'perso',
                title: 'Dev',
                yuiInstance: 'dev',
                start: '09:00',
            }),
            occ({ sourceId: 'perso', title: 'Libre', start: '10:00' }),
            occ({
                sourceId: 'perso',
                title: 'Boucle',
                yuiUnified: true,
                start: '11:00',
            }),
        ],
    };
    const v = buildView(cfg(), snaps, 'prod', FROM, TO);
    assert.deepStrictEqual(
        v.map((u) => u.title),
        ['Mien', 'Libre'],
    );
}

// source désactivée et agenda Unifié écartés
{
    const snaps = {
        off: [occ({ sourceId: 'off', title: 'Off' })],
        unifie: [occ({ sourceId: 'unifie', title: 'Copie' })],
        perso: [occ({ sourceId: 'perso', title: 'Vrai' })],
    };
    const v = buildView(cfg(), snaps, 'prod', FROM, TO);
    assert.deepStrictEqual(
        v.map((u) => u.title),
        ['Vrai'],
    );
}

// ancien id de l'instance : adopté, sauf doublon d'un des nôtres ; autre instance écartée
{
    const f = (title: string, date: string, inst: string) =>
        occ({
            sourceId: 'perso',
            title,
            date,
            ruleId: 'facture',
            yuiInstance: inst,
            key: `g:perso:${inst}-${date}`,
        });
    const snaps = {
        perso: [
            f('Facture nov', '2026-12-01', 'ancien'),
            f('Facture nov bis', '2026-12-01', 'prod'),
            f('Facture déc', '2026-12-31', 'ancien'),
            f('Facture dev', '2026-12-31', 'dev'),
        ],
    };
    const v = buildView(cfg(), snaps, 'prod', FROM, TO, ['ancien']);
    assert.deepStrictEqual(v.map((u) => u.title).sort(), [
        'Facture déc',
        'Facture nov bis',
    ]);
}

// fenêtre : chevauchement [from, to]
{
    const snaps = {
        perso: [
            occ({ sourceId: 'perso', title: 'Avant', date: '2026-11-20' }),
            occ({
                sourceId: 'perso',
                title: 'Vacances',
                date: '2026-11-27',
                endDate: '2026-11-30',
                allDay: true,
            }),
            occ({
                sourceId: 'perso',
                title: 'Nuit',
                date: '2026-11-28',
                start: '23:00',
                durationMin: 120,
            }),
            occ({ sourceId: 'perso', title: 'Après', date: '2027-04-01' }),
        ],
    };
    const v = buildView(cfg(), snaps, 'prod', FROM, TO);
    assert.deepStrictEqual(
        v.map((u) => u.title),
        ['Vacances', 'Nuit'],
    );
}

// renommage AVANT fusion : « Événement pro » renommé fusionne par similarité
{
    const pro = occ({
        sourceId: 'outlook-pro',
        title: 'Événement pro',
        location: 'Teams',
    });
    const perso = occ({
        sourceId: 'perso',
        title: 'Point équipe Airbus',
        eventId: 'gid-1',
        key: 'g:perso:gid-1',
    });
    // sans renommage : générique → fusion (contrôle)
    assert.strictEqual(
        buildView(
            cfg(),
            { 'outlook-pro': [pro], perso: [perso] },
            'prod',
            FROM,
            TO,
        ).length,
        1,
    );
    // renommé en un titre sans rapport : plus générique → séparés
    const c1 = cfg({
        renames: [
            {
                id: 'r',
                sourceId: 'outlook-pro',
                title: 'Dentiste',
                match: { title: { equals: 'événement pro' } },
            },
        ],
    });
    assert.strictEqual(
        buildView(
            c1,
            { 'outlook-pro': [pro], perso: [perso] },
            'prod',
            FROM,
            TO,
        ).length,
        2,
    );
    // renommé en un titre proche : fusion par similarité, titre le plus long
    const c2 = cfg({
        renames: [
            {
                id: 'r',
                sourceId: 'outlook-pro',
                title: 'Point équipe',
                match: { title: { equals: 'événement pro' } },
            },
        ],
    });
    const v = buildView(
        c2,
        { 'outlook-pro': [pro], perso: [perso] },
        'prod',
        FROM,
        TO,
    );
    assert.strictEqual(v.length, 1);
    assert.strictEqual(v[0].title, 'Point équipe Airbus');

    // AgendaEvent : gagnant Google → id Google
    const a = unifiedToAgendaEvent(v[0], c2.sources);
    assert.strictEqual(a.id, 'gid-1');
    assert.strictEqual(a.calendar, 'Perso');
    assert.strictEqual(a.calendarId, 'perso');
    assert.deepStrictEqual(a.sources, ['Perso', 'Outlook pro']);
    assert.strictEqual(a.role, 'pro');
    assert.strictEqual(a.location, 'Teams');
    assert.strictEqual(a.title, 'Point équipe Airbus');
    assert.strictEqual(a.durationMin, 60);
    assert.strictEqual(a.start, '14:00');
    assert.deepStrictEqual(
        [...a.memberKeys!].sort(),
        v[0].members.map((m) => m.key).sort(),
        'clés des membres portées',
    );

    // gagnant ICS → clé de l'occurrence
    const solo = buildView(
        cfg(),
        { 'outlook-pro': [{ ...pro, title: 'Revue' }] },
        'prod',
        FROM,
        TO,
    );
    const b = unifiedToAgendaEvent(solo[0], cfg().sources);
    assert.strictEqual(b.id, pro.key);
    assert.ok(b.id.startsWith('ics:outlook-pro:'));
    assert.strictEqual(b.calendar, 'Outlook pro');
    assert.deepStrictEqual(b.sources, ['Outlook pro']);
    assert.strictEqual(b.role, 'pro');
}

// unmerge appliqué
{
    const pro = occ({ sourceId: 'outlook-pro', title: 'Busy' });
    const perso = occ({ sourceId: 'perso', title: 'Dentiste' });
    const c = cfg({
        unmerge: [{ id: 'u', a: pro.key, b: perso.key, date: pro.date }],
    });
    assert.strictEqual(
        buildView(c, { 'outlook-pro': [pro], perso: [perso] }, 'prod', FROM, TO)
            .length,
        2,
    );
}

// Nom affiché : appliqué après la fusion, trouvé par n'importe quelle clé
{
    const pro = occ({
        sourceId: 'outlook-pro',
        title: 'Professional meeting',
        key: 'ics:outlook-pro:U1',
    });
    const autre = occ({
        sourceId: 'outlook-pro',
        title: 'Professional meeting',
        key: 'ics:outlook-pro:U2',
        start: '18:00',
    });
    const c = cfg({
        names: [
            {
                id: 'en-1',
                keys: ['ics:outlook-pro:U1'],
                date: pro.date,
                title: 'Afterwork',
            },
        ],
    });
    const v = buildView(c, { 'outlook-pro': [pro, autre] }, 'prod', FROM, TO);
    const named = v.find((u) => u.nameId === 'en-1');
    assert.strictEqual(named?.title, 'Afterwork');
    assert.strictEqual(named?.originalTitle, 'Professional meeting');
    const other = v.find((u) => u.members[0].key === 'ics:outlook-pro:U2');
    assert.strictEqual(other?.title, 'Professional meeting');
    assert.strictEqual(other?.nameId, undefined);
}

console.log('view.test.ts OK');
