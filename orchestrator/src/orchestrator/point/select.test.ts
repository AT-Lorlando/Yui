import assert from 'assert';
import { byDefault, sectionOf, type PointItem } from './model';
import {
    eventItems,
    heldItems,
    mailItems,
    pastEvents,
    taskItems,
    uniqueItems,
} from './select';
import { NOW, at, card, event, held, mail } from './fixtures.test';

const ids = (items: PointItem[]) => items.map((i) => i.id);
const byId = (items: PointItem[], id: string) => {
    const i = items.find((x) => x.id === id);
    assert.ok(i, `${id} absent de ${ids(items)}`);
    return i;
};

function tasks(): void {
    const items = taskItems(
        [
            card({ id: 'late', dueDate: '2026-03-03' }),
            card({ id: 'today', dueDate: '2026-03-06', dueTime: '18:00' }),
            card({ id: 'urgent', tags: ['Urgent'], body: '\n 05 61 \nsuite' }),
            card({ id: 'j3', dueDate: '2026-03-09' }),
            card({ id: 'j4', dueDate: '2026-03-10' }),
            card({ id: 'undated' }),
            card({ id: 'done', state: 'done', doneAt: at(6) }),
            card({ id: 'canceled', state: 'canceled' }),
            card({ id: 'milk', list: 'courses' }),
            card({ id: 'bill', list: 'maison', dueDate: '2026-03-06' }),
        ],
        NOW,
    );
    const seen = Object.fromEntries(
        items.map((i) => [
            i.id,
            [sectionOf(i, NOW), i.must ? 'must' : i.linkedOnly ? 'linked' : ''],
        ]),
    );
    assert.deepStrictEqual(seen, {
        'task:late': ['todo', 'must'],
        'task:today': ['todo', 'must'],
        'task:urgent': ['todo', 'must'],
        'task:j3': ['upcoming', 'must'],
        'task:j4': ['upcoming', 'linked'],
        'task:undated': ['todo', 'linked'],
        'task:bill': ['todo', 'must'],
    });
    const urgent = byId(items, 'task:urgent');
    assert.strictEqual(urgent.urgent, true);
    assert.strictEqual(urgent.info, '05 61');
    const today = byId(items, 'task:today');
    assert.deepStrictEqual([today.date, today.time], ['2026-03-06', '18:00']);

    // La date qui passe fait changer de partie, sans relire Techō.
    const j3 = byId(items, 'task:j3');
    assert.strictEqual(sectionOf(j3, new Date(2026, 2, 9, 8)), 'todo');

    // Une échéance déplacée ou un titre changé = du nouveau.
    const fp = (over: object) =>
        taskItems([card({ id: 'a', ...over })], NOW)[0].fp;
    assert.notStrictEqual(fp({}), fp({ dueDate: '2026-03-06' }));
    assert.notStrictEqual(fp({}), fp({ title: 'Autre' }));
    assert.strictEqual(fp({}), fp({ body: 'note ajoutée' }));
}

function events(): void {
    const items = eventItems(
        [
            event({ id: 'past', start: '09:00' }),
            event({ id: 'running', start: '13:30', durationMin: 60 }),
            event({
                id: 'later',
                start: '16:00',
                end: '17:00',
                location: 'Salle 2',
            }),
            event({ id: 'tomorrow', date: '2026-03-07', mode: 'visio' }),
            event({ id: 'sunday', date: '2026-03-08' }),
            event({ id: 'family', role: 'famille' }),
            event({ id: 'weeknum', role: 'ignore', allDay: true }),
            event({ id: 'd1', title: 'Point Équipe', date: '2026-03-10' }),
            event({ id: 'd2', title: 'point equipe', date: '2026-03-09' }),
            event({
                id: 'trip',
                title: 'Séminaire',
                allDay: true,
                date: '2026-03-05',
                endDate: '2026-03-07',
            }),
            // Un événement de plusieurs jours est rendu une fois par jour.
            event({
                id: 'trip',
                title: 'Séminaire',
                allDay: true,
                date: '2026-03-05',
                endDate: '2026-03-07',
            }),
            event({
                id: 'over',
                title: 'Salon',
                allDay: true,
                date: '2026-03-04',
                endDate: '2026-03-05',
            }),
        ],
        NOW,
    );
    assert.deepStrictEqual(ids(items).sort(), [
        'event:k:d2',
        'event:k:family',
        'event:k:later',
        'event:k:running',
        'event:k:sunday',
        'event:k:tomorrow',
        'event:k:trip',
    ]);
    const must = items.filter((i) => i.must).map((i) => i.id);
    assert.deepStrictEqual(must.sort(), [
        'event:k:later',
        'event:k:running',
        'event:k:tomorrow',
        'event:k:trip',
    ]);
    assert.ok(items.every((i) => !i.linkedOnly));
    assert.ok(items.every((i) => sectionOf(i, NOW) === 'upcoming'));
    assert.strictEqual(byId(items, 'event:k:later').info, 'Salle 2');
    assert.strictEqual(byId(items, 'event:k:later').endTime, '17:00');
    assert.strictEqual(byId(items, 'event:k:tomorrow').info, 'visio');

    // Titre répété : la réunion déjà finie ce matin ne cache pas la suivante.
    const daily = eventItems(
        [
            event({ id: 'a', title: 'Mêlée', start: '09:00' }),
            event({ id: 'b', title: 'Mêlée', date: '2026-03-09' }),
        ],
        NOW,
    );
    assert.deepStrictEqual(ids(daily), ['event:k:b']);
    // Deux fois le même jour : ce sont deux rendez-vous.
    const twice = eventItems(
        [
            event({ id: 'a', title: 'Point', start: '15:00' }),
            event({ id: 'b', title: 'Point', start: '17:00' }),
            event({ id: 'c', title: 'Point', date: '2026-03-07' }),
        ],
        NOW,
    );
    assert.deepStrictEqual(ids(twice), ['event:k:a', 'event:k:b']);

    // L'identité tient quand une deuxième source apporte sa copie.
    const both = eventItems([event({ id: 'g', keys: ['z:1', 'b:2'] })], NOW)[0];
    assert.strictEqual(both.id, 'event:b:2');
    assert.deepStrictEqual(both.ids.sort(), [
        'event:b:2',
        'event:g',
        'event:z:1',
    ]);
    assert.strictEqual(
        eventItems([event({ id: 'g', keys: [] })], NOW)[0].id,
        'event:g',
    );

    // Lien de visio : ouvert d'un tap, jamais montré en guise de lieu.
    const link = 'https://meet.exemple.fr/abc';
    const visio = eventItems(
        [event({ id: 'v', location: link, meetLink: null, mode: 'visio' })],
        NOW,
    )[0];
    assert.strictEqual(visio.info, 'visio');
    assert.strictEqual(visio.url, link);
    const room = eventItems(
        [event({ id: 'r', location: `Salle 2 ${link}`, mode: 'visio' })],
        NOW,
    )[0];
    assert.deepStrictEqual([room.info, room.url], ['Salle 2', link]);

    // Passe minuit : pas fini à 00:30.
    const night = eventItems(
        [event({ id: 'n', start: '23:00', durationMin: 120 })],
        new Date(2026, 2, 7, 0, 30),
    );
    assert.deepStrictEqual(ids(night), ['event:k:n']);
}

function past(): void {
    const list = [
        event({ id: 'morning', start: '09:00' }),
        event({ id: 'before', date: '2026-03-05', start: '09:00' }),
        event({ id: 'evening', date: '2026-03-05', start: '18:00' }),
        event({ id: 'later', start: '16:00' }),
        event({ id: 'allday', allDay: true, date: '2026-03-05' }),
        event({ id: 'kids', role: 'famille', start: '09:00' }),
        event({ id: 'week', role: 'ignore', start: '09:00' }),
    ];
    assert.deepStrictEqual(ids(pastEvents(list, at(5, 12), NOW)), [
        'event:k:morning',
        'event:k:evening',
    ]);
}

function mails(): void {
    const items = mailItems(
        [
            mail({
                mailId: 'ask',
                subject: 'Contrat',
                ask: 'Renvoie le contrat signé à Michel',
                dueAt: '2026-03-10',
            }),
            mail({
                mailId: 'notify',
                notify: true,
                urgency: 'now',
                reason: 'Paiement de 120 €',
            }),
            // Une alerte vaut pour son jour : ensuite, on peut l'écarter.
            mail({
                mailId: 'notify-old',
                notify: true,
                urgency: 'now',
                at: at(5, 23),
            }),
            mail({ mailId: 'read', at: at(4) }),
            mail({ mailId: 'read-old', at: at(2) }),
            mail({ mailId: 'ask-old', ask: 'Réponds', at: at(1, 0) }),
            mail({
                mailId: 'ask-too-old',
                ask: 'Réponds',
                at: at(1) - 3 * 864e5,
            }),
            mail({ mailId: 'unread', read: false, notify: true }),
            mail({ mailId: 'spam', stage: 'spam', notify: true }),
        ],
        NOW,
    );
    assert.deepStrictEqual(ids(items), [
        'mail:ask',
        'mail:notify',
        'mail:notify-old',
        'mail:read',
        'mail:ask-old',
    ]);
    const old = byId(items, 'mail:notify-old');
    assert.deepStrictEqual(
        [old.must, old.urgent, old.linkedOnly],
        [false, false, false],
    );
    const ask = byId(items, 'mail:ask');
    assert.strictEqual(ask.title, 'Renvoie le contrat signé à Michel');
    assert.strictEqual(ask.info, 'Michel · Contrat');
    assert.strictEqual(ask.date, '2026-03-10');
    assert.deepStrictEqual([ask.must, ask.ask], [true, true]);
    const notify = byId(items, 'mail:notify');
    assert.strictEqual(notify.title, 'Objet notify');
    assert.strictEqual(notify.info, 'Michel · Paiement de 120 €');
    assert.deepStrictEqual([notify.must, notify.urgent], [true, true]);
    assert.strictEqual(byId(items, 'mail:read').linkedOnly, true);

    // Une demande datée tient jusqu'à son échéance, puis une semaine en retard.
    const due = [mail({ mailId: 'due', ask: 'Paie', dueAt: '2026-03-20' })];
    for (const [day, n] of [
        [20, 1],
        [27, 1],
        [28, 0],
    ])
        assert.strictEqual(
            mailItems(due, new Date(2026, 2, day, 9)).length,
            n,
            `le ${day}`,
        );

    // Une conversation = une ligne : sa dernière demande, que rien n'efface,
    // sinon son dernier mail, quel que soit l'ordre lu.
    const thread = mailItems(
        [
            mail({
                mailId: 'm1',
                subject: 'Devis',
                ask: 'Envoie le devis',
                at: at(5),
            }),
            mail({ mailId: 'm3', subject: 'RE: Re : devis', at: at(6) }),
            mail({
                mailId: 'm2',
                subject: 'TR: Devis',
                ask: 'Renvoie le devis',
                at: at(5, 12),
            }),
            mail({ mailId: 'n1', subject: 'Salle', at: at(5) }),
            mail({ mailId: 'n2', subject: 'Re: Salle', at: at(6) }),
            mail({
                mailId: 'other',
                subject: 'Devis',
                from: 'Anne <anne@exemple.fr>',
            }),
        ],
        NOW,
    );
    assert.deepStrictEqual(ids(thread).sort(), [
        'mail:m2',
        'mail:n2',
        'mail:other',
    ]);
    assert.strictEqual(
        mailItems([mail({ mailId: 'x', subject: ' ', notify: true })], NOW)[0]
            .title,
        '(sans objet)',
    );
}

function heldEvents(): void {
    const items = heldItems([
        held({ key: 'i1' }),
        held({ key: 'i2', at: at(5) }),
        held({ key: 'i3', at: at(4) }),
        held({ key: 'i4', at: at(3) }),
        held({ key: 'u', importance: 'utile', at: at(1) }),
        held({ key: 'crit', importance: 'critique', at: at(2) }),
        held({
            key: 'urg',
            importance: 'urgent',
            facts: ['nature:agenda-far', 'Deuxième ligne'],
            link: 'https://koya.exemple/1',
        }),
    ]);
    assert.deepStrictEqual(ids(items), [
        'held:koya:crit',
        'held:koya:urg',
        'held:koya:u',
        'held:koya:i1',
        'held:koya:i2',
        'held:koya:i3',
        'held:koya:i4',
    ]);
    const urg = byId(items, 'held:koya:urg');
    assert.strictEqual(urg.info, 'Deuxième ligne');
    assert.strictEqual(urg.url, 'https://koya.exemple/1');
    assert.deepStrictEqual(
        items.map((i) => i.must),
        [true, true, true, false, false, false, false],
    );
}

/** Le même mail vu par le journal et par la file des retenus : une seule ligne. */
function duplicates(): void {
    const h = heldItems([
        held({ source: 'mail', key: 'mail-info-a' }),
        held({ source: 'mail', key: 'mail-notify-b', importance: 'utile' }),
        held({ source: 'mail', key: 'mail-info-c' }),
        held({ source: 'mail', key: 'mail-notify-e', importance: 'utile' }),
    ]);
    const m = mailItems(
        [
            mail({ mailId: 'a', subject: 'A' }),
            mail({ mailId: 'b', subject: 'B', notify: true }),
            mail({ mailId: 'c', subject: 'C', ask: 'Réponds à Michel' }),
            mail({ mailId: 'd', subject: 'D' }),
            mail({ mailId: 'e', subject: 'E', notify: true, at: at(5) }),
        ],
        NOW,
    );
    // Demande et alerte : la ligne du mail ; simple information : le retenu.
    const unique = uniqueItems([...h, ...m]);
    assert.deepStrictEqual(ids(unique).sort(), [
        'held:mail:mail-info-a',
        'mail:b',
        'mail:c',
        'mail:d',
        'mail:e',
    ]);
    assert.strictEqual(byId(unique, 'mail:e').must, false, "alerte d'hier");
}

function order(): void {
    const items = [
        ...heldItems([held({ key: 'h', importance: 'utile' })]),
        ...mailItems(
            [
                mail({ mailId: 'alert', notify: true }),
                mail({ mailId: 'ask', ask: 'Réponds' }),
                mail({ mailId: 'ask-late', ask: 'Paie', dueAt: '2026-03-05' }),
            ],
            NOW,
        ),
        ...taskItems(
            [
                card({ id: 'undated' }),
                card({ id: 'today', dueDate: '2026-03-06' }),
                card({
                    id: 'today-8',
                    dueDate: '2026-03-06',
                    dueTime: '08:00',
                }),
                card({ id: 'urgent', tags: ['urgent'] }),
                card({ id: 'late', dueDate: '2026-03-01' }),
            ],
            NOW,
        ),
    ];
    assert.deepStrictEqual(ids([...items].sort(byDefault(NOW))), [
        'task:late',
        'mail:ask-late',
        'task:urgent',
        'task:today-8',
        'task:today',
        'mail:ask',
        'mail:alert',
        'held:koya:h',
        'task:undated',
    ]);
}

tasks();
events();
past();
mails();
heldEvents();
duplicates();
order();
console.log('select.test.ts ok');
