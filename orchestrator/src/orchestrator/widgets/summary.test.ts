import assert from 'assert';
import {
    buildAgendaSection,
    buildMonthSection,
    buildTodos,
    buildWidgetSummary,
    dayLabel,
    mergePlayer,
    weatherIcon,
    type SummaryParts,
} from './summary';
import { renderPoint, type PointRow } from '../point/view';

// 1er décembre 2026, 10:00 heure locale.
const now = new Date(2026, 11, 1, 10, 0);
const empty: SummaryParts = {
    presence: null,
    doors: null,
    lights: null,
    weather: null,
    plans: null,
    agenda: null,
    wakeups: null,
    timers: null,
    parcels: null,
    player: null,
    mail: null,
};

// ── Tout absent → toutes les sections null, jamais d'exception ─────────────
{
    const s = buildWidgetSummary(empty, now);
    assert.strictEqual(s.generatedAt, now.toISOString());
    for (const k of [
        'presence',
        'door',
        'lights',
        'weather',
        'days',
        'wakeup',
        'timers',
        'parcels',
        'player',
        'mail',
    ] as const) {
        assert.strictEqual(s[k], null, `${k} null`);
    }
}

// ── Sources malformées → section null (pas de throw) ───────────────────────
{
    const s = buildWidgetSummary(
        {
            ...empty,
            doors: 'Erreur' as unknown,
            lights: { not: 'array' } as unknown,
            weather: { current: 'x', forecast: null },
            timers: 'nope' as unknown,
            parcels: 42 as unknown as never,
            player: { spotify: null, wiim: null },
        },
        now,
    );
    assert.strictEqual(s.door, null);
    assert.strictEqual(s.lights, null);
    assert.strictEqual(s.weather, null);
    assert.strictEqual(s.timers, null);
    assert.strictEqual(s.parcels, null);
    assert.strictEqual(s.player, null, 'aucune source lecteur → null');
}

// ── Présence ──────────────────────────────────────────────────────────────
assert.deepStrictEqual(
    buildWidgetSummary({ ...empty, presence: 'home' }, now).presence,
    { state: 'home' },
);
assert.strictEqual(
    buildWidgetSummary({ ...empty, presence: 'bogus' }, now).presence,
    null,
);

// ── Porte : deux formes (state.stateName / stateName), nukiId ──────────────
assert.deepStrictEqual(
    buildWidgetSummary(
        {
            ...empty,
            doors: [
                { nukiId: 7, name: 'Entrée', state: { stateName: 'unlocked' } },
            ],
        },
        now,
    ).door,
    { id: 7, name: 'Entrée', state: 'unlocked' },
);
assert.deepStrictEqual(
    buildWidgetSummary(
        { ...empty, doors: [{ id: 1, stateName: 'locked' }] },
        now,
    ).door,
    { id: 1, name: null, state: 'locked' },
);
assert.strictEqual(buildWidgetSummary({ ...empty, doors: [] }, now).door, null);

// ── Lampes : compte + pièces allumées (ordre d'apparition, sans doublon) ───
{
    const s = buildWidgetSummary(
        {
            ...empty,
            lights: [
                { room: 'Salon', state: { on: true } },
                { room: 'Cuisine', state: { on: false } },
                { room: 'Salon', state: { on: true } },
                { room: 'Chambre', on: true },
                { state: { on: true } },
            ],
        },
        now,
    );
    assert.deepStrictEqual(s.lights, {
        on: 4,
        total: 5,
        rooms: ['Salon', 'Chambre'],
    });
}

// ── Météo ─────────────────────────────────────────────────────────────────
{
    const s = buildWidgetSummary(
        {
            ...empty,
            weather: {
                current: { condition: 'Nuageux', temperature_c: 8.4 },
                forecast: {
                    forecast: [
                        { date: '2026-12-01', temp_min_c: 4, temp_max_c: 10 },
                    ],
                },
            },
        },
        now,
    );
    assert.deepStrictEqual(s.weather, {
        temp: 8,
        icon: 'cloud',
        text: 'Nuageux',
        min: 4,
        max: 10,
        forecast: [
            {
                date: '2026-12-01',
                min: 4,
                max: 10,
                icon: 'cloud-sun',
                text: '',
                rain: null,
            },
        ],
    });
    // Sans prévision : min/max null
    const s2 = buildWidgetSummary(
        {
            ...empty,
            weather: {
                current: { condition: 'Ciel dégagé', temperature_c: 3 },
                forecast: null,
            },
        },
        now,
    );
    assert.deepStrictEqual(s2.weather, {
        temp: 3,
        icon: 'sun',
        text: 'Ciel dégagé',
        min: null,
        max: null,
        forecast: [],
    });
}
assert.strictEqual(weatherIcon('Orage'), 'storm');
assert.strictEqual(weatherIcon('Pluie légère'), 'rain');
assert.strictEqual(weatherIcon('Bruine dense'), 'rain');
assert.strictEqual(weatherIcon('Neige forte'), 'snow');
assert.strictEqual(weatherIcon('Brouillard'), 'fog');
assert.strictEqual(weatherIcon('Partiellement nuageux'), 'cloud');
assert.strictEqual(weatherIcon('Variable'), 'cloud-sun');
assert.strictEqual(weatherIcon(''), 'cloud-sun');

// ── Libellés de journée ───────────────────────────────────────────────────
assert.strictEqual(
    dayLabel({ date: 'x', mode: 'onsite', reason: 'semaine' }),
    'Sur site',
);
assert.strictEqual(
    dayLabel({ date: 'x', mode: 'remote', reason: 'defaut' }),
    'Télétravail',
);
assert.strictEqual(
    dayLabel({ date: 'x', mode: 'off', reason: 'semaine' }),
    'Repos',
);
assert.strictEqual(
    dayLabel({ date: 'x', mode: 'remote', reason: 'conge', label: 'Congés' }),
    'Congé',
);
assert.strictEqual(
    dayLabel({ date: 'x', mode: 'remote', reason: 'ferie', label: 'Noël' }),
    'Férié · Noël',
);

// ── Jours : plan + agenda, filtre passé, numéros de semaine, borne 8 ───────
{
    const ev = (p: Record<string, unknown>) => ({
        title: 'X',
        start: null,
        end: null,
        allDay: false,
        mode: 'unknown',
        ruleId: null,
        calendar: 'Perso',
        ...p,
    });
    const todayEvents = [
        ev({
            title: 'Semaine 49',
            allDay: true,
            calendar: 'Numéros de semaine',
        }),
        ev({ title: 'Passé', start: '08:00', end: '09:00' }),
        ev({ title: 'En cours', start: '09:30', end: '10:30', mode: 'visio' }),
        ev({ title: 'Journée', allDay: true }),
        ...Array.from({ length: 9 }, (_, i) =>
            ev({ title: `R${i}`, start: `1${i}:15`, end: `1${i}:45` }),
        ),
    ];
    const s = buildWidgetSummary(
        {
            ...empty,
            plans: [
                { date: '2026-12-01', mode: 'onsite', reason: 'semaine' },
                { date: '2026-12-02', mode: 'remote', reason: 'semaine' },
            ],
            agenda: [
                { date: '2026-12-01', events: todayEvents },
                {
                    date: '2026-12-02',
                    events: [
                        ev({
                            title: 'Facturation',
                            start: '08:00',
                            end: '08:30',
                            ruleId: 'fact',
                        }),
                    ],
                },
            ],
        },
        now,
    );
    assert.ok(s.days);
    assert.strictEqual(s.days!.length, 2);
    const [d0, d1] = s.days!;
    assert.strictEqual(d0.date, '2026-12-01');
    assert.strictEqual(d0.kind, 'onsite');
    assert.strictEqual(d0.label, 'Sur site');
    assert.strictEqual(d0.start, '08:30', 'sur site sans heure → 08:30');
    assert.strictEqual(d0.end, '18:30');
    const titles = d0.events.map((e) => e.title);
    assert.ok(!titles.includes('Semaine 49'), 'numéros de semaine exclus');
    assert.ok(!titles.includes('Passé'), 'événement fini exclu');
    assert.deepStrictEqual(titles.slice(0, 2), ['Journée', 'En cours']);
    assert.strictEqual(d0.events.length, 8, 'borné à 8');
    assert.strictEqual(d0.more, 3, '11 à venir → 3 de plus');
    assert.deepStrictEqual(d0.events[1], {
        title: 'En cours',
        start: '09:30',
        end: '10:30',
        allDay: false,
        mode: 'visio',
        ruleId: null,
    });
    assert.strictEqual(d1.kind, 'remote');
    assert.strictEqual(d1.label, 'Télétravail');
    assert.strictEqual(d1.start, null);
    assert.strictEqual(d1.events[0].ruleId, 'fact');
    assert.strictEqual(d1.more, 0);
}

// Plan sans agenda (agenda KO) : jours présents, événements vides
{
    const s = buildWidgetSummary(
        {
            ...empty,
            plans: [{ date: '2026-12-01', mode: 'off', reason: 'semaine' }],
        },
        now,
    );
    assert.deepStrictEqual(s.days, [
        {
            date: '2026-12-01',
            kind: 'off',
            reason: 'semaine',
            label: 'Repos',
            start: null,
            end: null,
            events: [],
            more: 0,
            agendaOk: false,
        },
    ]);
}

// Titre très long tronqué
{
    const s = buildWidgetSummary(
        {
            ...empty,
            plans: [{ date: '2026-12-01', mode: 'remote', reason: 'semaine' }],
            agenda: [
                {
                    date: '2026-12-01',
                    events: [{ title: 'a'.repeat(200), allDay: true }],
                },
            ],
        },
        now,
    );
    assert.strictEqual(s.days![0].events[0].title.length, 80);
    assert.strictEqual(s.days![0].agendaOk, true);
}

// ── Réveil : prochain à venir ─────────────────────────────────────────────
{
    const at = new Date(2026, 11, 2, 7, 0).getTime();
    const s = buildWidgetSummary(
        {
            ...empty,
            wakeups: [
                { at: now.getTime() - 1000, name: 'Passé', source: 'fixed' },
                { at, name: 'Semaine', source: 'phone' },
            ],
        },
        now,
    );
    assert.deepStrictEqual(s.wakeup, {
        at: new Date(at).toISOString(),
        name: 'Semaine',
        source: 'phone',
        room: null,
        rampMin: null,
        brief: false,
    });
    assert.strictEqual(
        buildWidgetSummary({ ...empty, wakeups: [] }, now).wakeup,
        null,
    );
}

// ── Minuteurs : actifs seulement, triés ───────────────────────────────────
{
    const t = now.getTime();
    const s = buildWidgetSummary(
        {
            ...empty,
            timers: [
                { id: 'b', label: 'Lessive', fires_at: t + 3600e3 },
                {
                    id: 'a',
                    label: 'Pâtes',
                    fires_at: t + 60e3,
                    room: 'Cuisine',
                },
                { id: 'c', label: 'Fini', fires_at: t - 1 },
            ],
        },
        now,
    );
    assert.deepStrictEqual(s.timers, [
        { id: 'a', label: 'Pâtes', firesAt: t + 60e3, room: 'Cuisine' },
        { id: 'b', label: 'Lessive', firesAt: t + 3600e3, room: null },
    ]);
    assert.deepStrictEqual(
        buildWidgetSummary({ ...empty, timers: [] }, now).timers,
        [],
        'aucun minuteur = liste vide (pas null)',
    );
}

// ── Colis : ordre métier, livrés < 24 h, libellé ──────────────────────────
{
    const t = now.getTime();
    const p = (id: string, status: string, ageH: number, extra = {}) => ({
        id,
        tracking: `T${id}`,
        status,
        updatedAt: t - ageH * 3600e3,
        ...extra,
    });
    const s = buildWidgetSummary(
        {
            ...empty,
            parcels: [
                p('1', 'delivered', 2, { label: 'ASOS' }),
                p('2', 'in_transit', 1, {
                    content: 'Clavier',
                    label: 'AMAZON',
                }),
                p('3', 'pickup_ready', 30),
                p('4', 'delivered', 30),
                p('5', 'out_for_delivery', 5),
                p('6', 'problem', 3),
            ],
        },
        now,
    );
    assert.deepStrictEqual(
        s.parcels!.map((x) => x.id),
        ['3', '5', '6', '2', '1'],
    );
    assert.strictEqual(s.parcels![3].label, 'Clavier');
    assert.strictEqual(s.parcels![4].label, 'ASOS');
    assert.strictEqual(s.parcels![0].label, 'T3');
    assert.strictEqual(
        s.parcels![0].at,
        new Date(t - 30 * 3600e3).toISOString(),
    );
}

// ── Lecteur : fusion identique à l'app ────────────────────────────────────
{
    const wiimCast = {
        status: 'play',
        playing: true,
        volume: 30,
        title: 'Cast title',
        artist: 'A',
        art: 'http://art',
        controller: 'wiim',
    };
    assert.deepStrictEqual(
        mergePlayer({ playing: true, track: 'S' }, wiimCast),
        {
            controller: 'wiim',
            playing: true,
            title: 'Cast title',
            artist: 'A',
            album: null,
            art: 'http://art',
            source: 'Cast',
            volume: 30,
        },
    );
    const viaSpotify = mergePlayer(
        {
            playing: true,
            track: 'Midnight City',
            artist: 'M83',
            album: 'Hurry Up',
            device: { name: 'WiiM', volume: 35 },
        },
        { ...wiimCast, controller: 'spotify', art: 'http://cover' },
    );
    assert.deepStrictEqual(viaSpotify, {
        controller: 'spotify',
        playing: true,
        title: 'Midnight City',
        artist: 'M83',
        album: 'Hurry Up',
        art: 'http://cover',
        source: 'Spotify',
        volume: 35,
    });
    const idle = mergePlayer(
        { playing: false },
        { ...wiimCast, controller: 'idle', playing: false, volume: 12 },
    );
    assert.deepStrictEqual(idle, {
        controller: 'idle',
        playing: false,
        title: null,
        artist: null,
        album: null,
        art: null,
        source: 'Spotify',
        volume: 12,
    });
    // Spotify seul (WiiM injoignable), en pause mais avec un titre
    assert.strictEqual(
        mergePlayer({ playing: false, track: 'X' }, null)!.controller,
        'spotify',
    );
    assert.strictEqual(mergePlayer(null, null), null);
    // Source WiiM nommée
    assert.strictEqual(
        mergePlayer(null, { ...wiimCast, source: 'airplay' })!.source,
        'AirPlay',
    );
}

// ── Courrier : signalés (≤ 5), nouveaux expéditeurs, retenus ──────────────
{
    const s = buildWidgetSummary(
        {
            ...empty,
            mail: {
                triage: {
                    pendingCount: 3,
                    actions: Array.from({ length: 7 }, (_, i) => ({
                        from: `F${i}`,
                        subject: `S${i}`,
                    })),
                },
                held: 4,
            },
        },
        now,
    );
    assert.strictEqual(s.mail!.flagged.length, 5);
    assert.deepStrictEqual(s.mail!.flagged[0], { from: 'F0', subject: 'S0' });
    assert.strictEqual(s.mail!.newSenders, 3);
    assert.strictEqual(s.mail!.held, 4);
    // Au-delà du plafond : le compte des signalés cachés
    assert.strictEqual(s.mail!.more, 2);
    // Brique courrier inactive mais retenus lisibles
    assert.deepStrictEqual(
        buildWidgetSummary({ ...empty, mail: { triage: null, held: 2 } }, now)
            .mail,
        { flagged: [], more: 0, newSenders: 0, held: 2 },
    );
    // Rien de lisible
    assert.strictEqual(
        buildWidgetSummary(
            { ...empty, mail: { triage: null, held: null } },
            now,
        ).mail,
        null,
    );
}

// ── `failed` : source en échec ≠ rien à signaler ───────────────────────────
{
    // Tout absent : toutes les sections sont en échec.
    assert.deepStrictEqual(buildWidgetSummary(empty, now).failed.sort(), [
        'agenda',
        'days',
        'door',
        'lights',
        'mail',
        'month',
        'parcels',
        'player',
        'point',
        'presence',
        'tasks',
        'timers',
        'todos',
        'wakeup',
        'weather',
    ]);
    // Sources lues mais vides : sections null (ou vides) et PAS en échec —
    // le widget doit effacer l'ancienne valeur (réveil désactivé…).
    const s = buildWidgetSummary(
        {
            ...empty,
            presence: 'home',
            doors: [],
            lights: [],
            plans: [],
            agenda: [],
            wakeups: [{ at: now.getTime() - 1000, name: 'Passé', source: 'x' }],
            timers: [],
            parcels: [],
            mail: { triage: null, held: 0 },
            todos: { postits: [], doing: { total: 0, tasks: [] } },
            tasks: [],
            point: renderPoint(null, [], now),
        },
        now,
    );
    assert.deepStrictEqual(s.tasks, { items: [], more: 0 });
    assert.strictEqual(s.point, null, 'effacé : le widget se vide');
    assert.strictEqual(s.wakeup, null);
    assert.strictEqual(s.door, null);
    assert.strictEqual(s.days, null);
    assert.deepStrictEqual(s.failed.sort(), ['player', 'weather']);
    // Source malformée = échec (on ne sait pas ce qu'il en est vraiment).
    const bad = buildWidgetSummary(
        {
            ...empty,
            doors: 'Erreur' as unknown,
            weather: { current: 'x', forecast: null },
            player: { spotify: null, wiim: null },
        },
        now,
    );
    assert.ok(bad.failed.includes('door'));
    assert.ok(bad.failed.includes('weather'));
    assert.ok(bad.failed.includes('player'));
}

// ── Agenda 7 jours : finis retirés aujourd'hui, couleur validée, plafond ──
{
    const agenda = [
        {
            date: '2026-12-01',
            events: [
                { title: 'Passé', start: '08:00', end: '09:00' },
                {
                    title: 'Point',
                    start: '14:00',
                    end: '15:00',
                    color: '#AABBCC',
                    mode: 'visio',
                },
                {
                    title: 'Sem. 49',
                    allDay: true,
                    calendar: 'Numéros de semaine',
                },
                { title: 'Anniv', allDay: true, color: 'red' },
            ],
        },
        {
            date: '2026-12-03',
            events: Array.from({ length: 9 }, (_, i) => ({
                title: `E${i}`,
                start: `1${i}:00`,
            })),
        },
    ];
    const a = buildAgendaSection(agenda, now)!;
    assert.strictEqual(a.ok, true);
    assert.strictEqual(a.days.length, 7);
    assert.strictEqual(a.days[0].date, '2026-12-01');
    assert.strictEqual(a.days[6].date, '2026-12-07');
    assert.deepStrictEqual(
        a.days[0].events.map((e) => e.title),
        ['Anniv', 'Point'],
    );
    assert.strictEqual(a.days[0].events[1].color, '#aabbcc');
    assert.strictEqual(a.days[0].events[1].mode, 'visio');
    assert.strictEqual(a.days[0].events[0].color, null);
    assert.strictEqual(a.days[2].events.length, 6);
    assert.strictEqual(a.days[2].more, 3);
    assert.deepStrictEqual(a.days[1].events, []);
    assert.strictEqual(buildAgendaSection(null, now), null);
    assert.strictEqual(buildAgendaSection([], now)!.ok, false);
}

// ── Mois : compteurs à partir d'aujourd'hui, fériés du mois et du suivant ──
{
    const m = buildMonthSection(
        [
            { date: '2026-11-30', events: [{ title: 'Hier' }] },
            { date: '2026-12-01', events: [{ title: 'A' }, { title: 'B' }] },
            { date: '2026-12-02', events: [] },
            {
                date: '2026-12-03',
                events: [
                    { title: 'Tard', start: '18:00' },
                    { title: 'Tôt', start: '08:00', color: '#AABBCC' },
                    { title: 'Congé', allDay: true },
                    { title: 'Midi', start: '12:00' },
                    { title: 'Soir', start: '20:00' },
                ],
            },
            {
                date: '2026-12-07',
                events: [{ title: 'S', calendar: 'Numéros de semaine' }],
            },
            { date: '2027-01-31', events: [{ title: 'Fin' }] },
        ],
        now,
    )!;
    assert.strictEqual(m.from, '2026-12-01');
    assert.strictEqual(m.to, '2027-01-31');
    assert.deepStrictEqual(m.counts, {
        '2026-12-01': 2,
        '2026-12-03': 5,
        '2027-01-31': 1,
    });
    // Titres : journées entières d'abord, puis par heure, 3 au plus (le
    // reste se déduit des compteurs) ; jamais les numéros de semaine.
    assert.deepStrictEqual(m.events, {
        '2026-12-01': [
            { title: 'A', color: null, allDay: false },
            { title: 'B', color: null, allDay: false },
        ],
        '2026-12-03': [
            { title: 'Congé', color: null, allDay: true },
            { title: 'Tôt', color: '#aabbcc', allDay: false },
            { title: 'Midi', color: null, allDay: false },
        ],
        '2027-01-31': [{ title: 'Fin', color: null, allDay: false }],
    });
    assert.deepStrictEqual(m.holidays, {
        '2026-12-25': 'Noël',
        '2027-01-01': "Jour de l'an",
    });
    assert.strictEqual(buildMonthSection(null, now), null);
}

// ── À faire : post-its et tâches en cours, bornés ─────────────────────────
{
    const t = buildTodos({
        postits: [
            ...Array.from({ length: 14 }, (_, i) => ({
                id: `p${i}`,
                title: `Post-it ${i}`,
                ageDays: i,
            })),
            { id: 'x' },
        ],
        doing: {
            total: 8,
            shown: 8,
            tasks: Array.from({ length: 8 }, (_, i) => ({
                id: `t${i}`,
                title: `Tâche ${i}`,
                project: i ? 'yui' : null,
            })),
        },
    })!;
    assert.strictEqual(t.postits.length, 12);
    assert.strictEqual(t.postitsMore, 2);
    assert.deepStrictEqual(t.postits[3], {
        id: 'p3',
        title: 'Post-it 3',
        ageDays: 3,
    });
    assert.strictEqual(t.doing.length, 6);
    assert.strictEqual(t.doingMore, 2);
    assert.strictEqual(t.doing[0].project, null);
    assert.strictEqual(t.doing[1].project, 'yui');
    // Yoji en panne des deux côtés → null (échec) ; un seul côté lisible → section.
    assert.strictEqual(buildTodos({ postits: 'Erreur', doing: null }), null);
    const half = buildTodos({ postits: [], doing: null })!;
    assert.deepStrictEqual(half.doing, []);
    assert.strictEqual(buildTodos(null), null);
}

// ── Météo : prévisions à partir d'aujourd'hui, réveil détaillé ─────────────
{
    const s = buildWidgetSummary(
        {
            ...empty,
            weather: {
                current: { temperature_c: 4.6, condition: 'Pluie' },
                forecast: {
                    forecast: [
                        { date: '2026-11-30', temp_min_c: 0, temp_max_c: 1 },
                        {
                            date: '2026-12-01',
                            condition: 'Ciel dégagé',
                            temp_min_c: 2,
                            temp_max_c: 9,
                            precipitation_prob: 12.4,
                        },
                        { date: '2026-12-02', condition: 'Neige' },
                    ],
                },
            },
            wakeups: [
                {
                    at: now.getTime() + 3600e3,
                    name: 'Semaine',
                    source: 'phone',
                    room: 'Chambre',
                    rampMin: 15,
                    brief: true,
                },
            ],
        },
        now,
    );
    assert.deepStrictEqual(s.weather!.forecast, [
        {
            date: '2026-12-01',
            min: 2,
            max: 9,
            icon: 'sun',
            text: 'Ciel dégagé',
            rain: 12,
        },
        {
            date: '2026-12-02',
            min: null,
            max: null,
            icon: 'snow',
            text: 'Neige',
            rain: null,
        },
    ]);
    assert.strictEqual(s.wakeup!.room, 'Chambre');
    assert.strictEqual(s.wakeup!.rampMin, 15);
    assert.strictEqual(s.wakeup!.brief, true);
    assert.ok(s.failed.includes('todos'));
    assert.ok(s.failed.includes('agenda'));
}

// ── Tâches Techō (widget À faire) : mur + datées ou urgentes des listes ────
{
    const task = (id: string, over: Record<string, unknown> = {}) => ({
        id,
        title: `Tâche ${id}`,
        body: 'détail jamais envoyé',
        tags: [] as string[],
        list: null as string | null,
        dueDate: null as string | null,
        dueTime: null as string | null,
        state: 'open' as const,
        doneAt: null,
        createdAt: 0,
        ...over,
    });
    const { tasks } = buildWidgetSummary(
        {
            ...empty,
            tasks: [
                task('libre'),
                task('courses', { list: 'courses' }),
                task('retard', { dueDate: '2026-11-29' }),
                task('urgent', { list: 'courses', tags: ['urgent'] }),
                ...Array.from({ length: 14 }, (_, i) => task(`n${i}`)),
            ],
        },
        now,
    );
    assert.deepStrictEqual(tasks!.items.slice(0, 2), [
        {
            id: 'retard',
            title: 'Tâche retard',
            dueDate: '2026-11-29',
            dueTime: null,
            urgent: false,
        },
        {
            id: 'urgent',
            title: 'Tâche urgent',
            dueDate: null,
            dueTime: null,
            urgent: true,
        },
    ]);
    assert.strictEqual(tasks!.items.length, 12);
    assert.strictEqual(tasks!.more, 5, 'la liste de courses ne compte pas');

    // Un titre trop long se coupe entre deux mots, et se voit coupé.
    const long = 'Renvoyer le contrat signé et ses annexes '.repeat(3).trim();
    const cut = buildWidgetSummary(
        { ...empty, tasks: [task('long', { title: long })] },
        now,
    ).tasks!.items[0].title;
    assert.strictEqual(
        cut,
        'Renvoyer le contrat signé et ses annexes Renvoyer le contrat signé et ses…',
    );
}

// ── Point : les premières lignes, le reste compté ──────────────────────────
{
    const row = (id: string, over: Partial<PointRow> = {}): PointRow => ({
        id,
        kind: 'task',
        title: `Ligne ${id}`,
        info: 'détail jamais envoyé',
        date: null,
        time: null,
        endTime: null,
        when: null,
        late: false,
        urgent: false,
        context: null,
        url: null,
        ...over,
    });
    const rows = (prefix: string, n: number) =>
        Array.from({ length: n }, (_, i) => row(`${prefix}${i}`));
    const { point } = buildWidgetSummary(
        {
            ...empty,
            point: {
                ...renderPoint(null, [], now),
                at: now.getTime(),
                headline: '1 en retard',
                todo: [
                    row('late', {
                        date: '2026-11-30',
                        time: '09:00',
                        late: true,
                        when: "en retard d'un jour",
                    }),
                    ...rows('t', 4),
                    row('t4', {
                        title: 'Renvoyer le contrat signé et ses annexes '.repeat(
                            3,
                        ),
                    }),
                ],
                upcoming: rows('u', 4),
                done: rows('d', 3),
                more: { todo: 2, upcoming: 1, done: 9 },
                suggestions: [
                    {
                        id: 's',
                        kind: 'create',
                        title: 'Préparer',
                        date: '2026-12-02',
                        when: 'demain',
                        about: 'Comité',
                        aboutWhen: 'demain',
                    },
                ],
                failed: ['mails'],
            },
        },
        now,
    );
    assert.deepStrictEqual(point!.items[0], {
        id: 'late',
        kind: 'task',
        title: 'Ligne late',
        date: '2026-11-30',
        time: '09:00',
        urgent: false,
    });
    assert.deepStrictEqual(
        point!.items.map((i) => i.id),
        ['late', 't0', 't1', 't2', 't3', 't4', 'u0', 'u1'],
    );
    assert.strictEqual(
        point!.items[5].title,
        'Renvoyer le contrat signé et ses annexes Renvoyer le contrat signé et ses…',
    );
    // Beaucoup de tâches ne cachent pas les deux prochains rendez-vous.
    const busy = buildWidgetSummary(
        {
            ...empty,
            point: {
                ...renderPoint(null, [], now),
                at: now.getTime(),
                todo: rows('t', 10),
                upcoming: rows('u', 3),
            },
        },
        now,
    ).point!;
    assert.deepStrictEqual(
        [busy.items.map((i) => i.id), busy.more],
        [['t0', 't1', 't2', 't3', 't4', 't5', 'u0', 'u1'], 5],
    );
    assert.deepStrictEqual(
        { ...point, items: undefined },
        {
            at: now.toISOString(),
            headline: '1 en retard',
            items: undefined,
            more: 5,
            suggestions: 1,
            failed: ['mails'],
        },
    );
}

console.log('widgets/summary.test.ts OK');
