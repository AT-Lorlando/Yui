import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-point-'));
process.env.YUI_DATA_DIR = tmp;
process.env.TECHO_API_URL = 'https://techo.exemple/api/v1';
process.env.TECHO_API_TOKEN = 'x';

import type { AgendaItem } from '../../input/routes/calendar';
import type { Event } from '../proactive/events';
import type { MailDecision } from '../proactive/mail/journal';
import type { TechoCard, TechoCardInput } from '../techo/cards';
import type { TechoResult } from '../techo/client';
import { card, event, held, mail } from './fixtures.test';
const { PointActionError, PointNotFound, PointService } =
    require('./service') as typeof import('./service');

const FILE = path.join(tmp, 'state', 'point.json');
const missing: TechoResult<never> = {
    ok: false,
    reason: 'missing',
    message: 'Tâche introuvable dans Techō',
};

/** Techō, agenda, courrier et LLM en mémoire. */
function world() {
    fs.rmSync(FILE, { force: true });
    const w = {
        now: new Date(2026, 2, 6, 9, 0),
        cards: [] as TechoCard[],
        events: [] as AgendaItem[],
        mails: [] as MailDecision[],
        held: [] as Event[],
        techoDown: false,
        agendaDown: false,
        agendaPartial: false,
        agendaLate: false,
        mailsLate: false,
        /** Retenus dits à voix haute. */
        told: [] as string[],
        reply: '{}' as string | Error | ((prompt: string) => string),
        /** Exécuté pendant qu'une lecture attend Techō. */
        reading: undefined as undefined | (() => Promise<unknown>),
        /** Exécuté pendant que le LLM réfléchit. */
        during: undefined as undefined | (() => Promise<unknown>),
        prompts: [] as string[],
        writes: [] as string[],
    };
    const fail: TechoResult<never> = {
        ok: false,
        reason: 'error',
        message: 'Techō injoignable',
    };
    const put = (
        id: string,
        patch: Partial<TechoCard>,
    ): TechoResult<TechoCard> => {
        if (w.techoDown) return fail;
        const i = w.cards.findIndex((c) => c.id === id);
        if (i < 0) return missing;
        w.cards[i] = { ...w.cards[i], ...patch };
        return { ok: true, value: w.cards[i] };
    };
    const deps = {
        cards: async (): Promise<TechoResult<TechoCard[]>> => {
            await w.reading?.();
            return w.techoDown ? fail : { ok: true, value: w.cards };
        },
        agenda: async () => {
            if (w.agendaDown) throw new Error('agenda illisible');
            return {
                events: w.events,
                complete: !w.agendaPartial,
                late: w.agendaLate,
            };
        },
        mails: () => {
            if (!w.mails) throw new Error('journal illisible');
            return { decisions: w.mails, late: w.mailsLate };
        },
        held: () => w.held,
        told: (keys: string[]) => {
            w.told.push(...keys);
        },
        contexts: () => [
            {
                id: 'c',
                title: 'Mission Alpha',
                note: null,
                until: null,
                createdAt: 0,
            },
        ],
        complete: async (_system: string, user: string) => {
            w.prompts.push(user);
            await w.during?.();
            if (w.reply instanceof Error) throw w.reply;
            return typeof w.reply === 'function' ? w.reply(user) : w.reply;
        },
        techo: {
            get: async (id: string): Promise<TechoResult<TechoCard>> => {
                if (w.techoDown) return fail;
                const c = w.cards.find((x) => x.id === id);
                return c ? { ok: true, value: c } : missing;
            },
            create: async (
                input: TechoCardInput,
            ): Promise<TechoResult<TechoCard>> => {
                if (w.techoDown) return fail;
                w.writes.push(
                    `create ${input.title} ${input.dueDate} ${input.originRef}`,
                );
                const { originRef: _, ...fields } = input;
                const c = card({ id: `new${w.cards.length}`, ...fields });
                w.cards.push(c);
                return { ok: true, value: c };
            },
            update: async (id: string, patch: object) => {
                w.writes.push(`update ${id} ${JSON.stringify(patch)}`);
                return put(id, patch);
            },
            complete: async (id: string, done: boolean) => {
                w.writes.push(`complete ${id} ${done}`);
                return put(id, {
                    state: done ? 'done' : 'open',
                    doneAt: done ? w.now.getTime() : null,
                });
            },
            remove: async (id: string): Promise<TechoResult<null>> => {
                w.writes.push(`remove ${id}`);
                if (w.techoDown) return fail;
                const n = w.cards.length;
                w.cards = w.cards.filter((c) => c.id !== id);
                return n === w.cards.length
                    ? missing
                    : { ok: true, value: null };
            },
        },
        now: () => w.now,
    };
    return { w, start: () => new PointService(deps) };
}

const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id);
const at = (day: number, h: number, m = 0) => new Date(2026, 2, day, h, m);
/** Nom court d'un élément dans un message au LLM. */
const nameIn = (prompt: string, label: string): string => {
    const line = prompt.split('\n').find((l) => l.includes(label));
    assert.ok(line, label);
    return line.split(' ')[0];
};
type Service = InstanceType<typeof PointService>;
/** « Effacer » depuis la page : tout ce qu'elle montre. */
const wipe = async (s: Service) => {
    const v = await s.view();
    return s.clear({
        at: v.at!,
        ids: ids([...v.todo, ...v.upcoming, ...v.suggestions]),
    });
};
const refused = (status: number, action: Promise<unknown>) =>
    assert.rejects(action, (e: any) => {
        assert.ok(e instanceof PointActionError, String(e));
        assert.strictEqual(e.status, status, e.message);
        return true;
    });

async function build(): Promise<void> {
    const { w, start } = world();
    const s = start();
    let v = await s.view();
    assert.deepStrictEqual([v.at, v.headline, v.aside], [null, null, 0]);
    assert.strictEqual(v.techoUrl, 'https://techo.exemple/');

    // LLM muet : le point sort, dans l'ordre par défaut, facultatifs compris.
    w.cards = [
        card({ id: 'late', dueDate: '2026-03-02' }),
        card({ id: 'today', dueDate: '2026-03-06' }),
        card({ id: 'undated', title: 'Relire le contrat' }),
    ];
    w.events = [
        event({ id: 'tomorrow', date: '2026-03-07' }),
        event({ id: 'far', date: '2026-03-11' }),
    ];
    w.mails = [mail({ mailId: 'm', ask: 'Réponds', at: at(5, 9).getTime() })];
    w.held = [held({ key: 'h', at: at(5, 9).getTime() })];
    w.reply = new Error('LLM muet');
    v = await s.refresh();
    assert.strictEqual(v.at, w.now.getTime());
    assert.deepStrictEqual(ids(v.todo), [
        'task:late',
        'task:today',
        'mail:m',
        'held:koya:h',
    ]);
    assert.deepStrictEqual(ids(v.upcoming), [
        'event:k:tomorrow',
        'event:k:far',
    ]);
    assert.strictEqual(v.undated, 1);
    assert.deepStrictEqual(v.suggestions, []);

    // Rangement : écarter, rattacher, ordonner.
    const alias = (label: string) => nameIn(w.prompts.at(-1)!, label);
    w.reply = JSON.stringify({
        order: [alias('Réponds')],
        drop: [alias('Rendez-vous far'), alias('Sujet h'), alias('Tâche late')],
        links: { [alias('Relire le contrat')]: 'c1' },
    });
    v = await s.refresh();
    assert.deepStrictEqual(ids(v.todo), [
        'task:late',
        'task:today',
        'task:undated',
        'mail:m',
    ]);
    assert.strictEqual(v.todo[2].context, 'Mission Alpha');
    assert.deepStrictEqual(ids(v.upcoming), ['event:k:tomorrow']);

    // Ce que le rangement a oublié suit ce qu'il a nommé, sans passer devant ;
    // ce qui arrive après le point, si.
    w.reply = JSON.stringify({ order: [alias('Tâche today')] });
    v = await s.refresh();
    assert.deepStrictEqual(ids(v.todo).slice(0, 2), [
        'task:today',
        'task:late',
    ]);
    w.cards.push(card({ id: 'new', dueDate: '2026-03-06' }));
    v = await s.view();
    assert.strictEqual(v.todo[0].id, 'task:new');

    // Cinq rattachés au plus, sauf ceux qui y sont de droit.
    w.cards = Array.from({ length: 9 }, (_, i) => card({ id: `u${i}` }));
    w.reply = JSON.stringify({
        links: Object.fromEntries(
            Array.from({ length: 9 }, (_, i) => [`t${i + 1}`, 'c1']),
        ),
    });
    v = await s.refresh();
    assert.strictEqual(v.todo.filter((r) => r.kind === 'task').length, 5);

    // Deux demandes à la fois : un seul appel.
    const n = w.prompts.length;
    const [a, b] = await Promise.all([s.refresh(), s.refresh()]);
    assert.strictEqual(w.prompts.length, n + 1);
    assert.deepStrictEqual(a, b);

    // Aucune source : tout est nommé, rien n'est « calme ».
    w.techoDown = w.agendaDown = true;
    w.mails = null as unknown as MailDecision[];
    v = await start().refresh();
    assert.deepStrictEqual(v.failed, ['tâches', 'agenda', 'mails']);
}

async function since(): Promise<void> {
    const { w, start } = world();
    const s = start();
    const done = (id: string, when: Date) =>
        card({ id, state: 'done', doneAt: when.getTime() });
    w.cards = [
        done('d10', new Date(2026, 1, 24, 12)),
        done('d2', at(4, 12)),
        done('d1', at(5, 12)),
        done('d0', at(6, 8, 30)),
    ];
    // Premier point : 24 h. Refait dans la journée : « Fait » ne se vide pas.
    assert.deepStrictEqual(ids((await s.refresh()).done), [
        'task:d0',
        'task:d1',
    ]);
    w.now = at(6, 18);
    assert.deepStrictEqual(ids((await s.refresh()).done), [
        'task:d0',
        'task:d1',
    ]);
    // Le lendemain : depuis le dernier point de la veille.
    w.cards.push(done('evening', at(6, 20)));
    w.now = at(7, 9);
    assert.deepStrictEqual(ids((await s.refresh()).done), ['task:evening']);
    w.now = at(7, 12);
    assert.deepStrictEqual(ids((await s.refresh()).done), ['task:evening']);
    // « Effacer » repart de zéro.
    await wipe(s);
    w.cards.push(done('after', at(7, 13)));
    w.now = at(7, 14);
    assert.deepStrictEqual(ids((await s.refresh()).done), ['task:after']);
    // Jamais plus de 7 jours.
    w.cards.push(done('trip', at(12, 9)));
    w.cards.push(done('trip-old', at(8, 9)));
    w.now = at(18, 9);
    assert.deepStrictEqual(ids((await s.refresh()).done), ['task:trip']);
}

async function follow(): Promise<void> {
    const { w, start } = world();
    const s = start();
    w.cards = [
        card({ id: 'a', dueDate: '2026-03-06' }),
        card({ id: 'b', dueDate: '2026-03-06' }),
        card({ id: 'c', dueDate: '2026-03-06' }),
    ];
    await s.refresh();
    // Cochée dans Techō, supprimée dans Techō : relu sans refaire le point.
    const calls = w.prompts.length;
    w.cards = [
        { ...w.cards[0], state: 'done', doneAt: w.now.getTime() },
        w.cards[2],
    ];
    let v = await s.view();
    assert.deepStrictEqual(
        [ids(v.todo), ids(v.done)],
        [['task:c'], ['task:a']],
    );
    assert.strictEqual(w.prompts.length, calls);

    // Techō muet, même après un redémarrage : les dernières connues.
    w.techoDown = true;
    v = await start().view();
    assert.deepStrictEqual(
        [ids(v.todo), ids(v.done)],
        [['task:c'], ['task:a']],
    );
    assert.deepStrictEqual(v.failed, ['tâches']);
    await refused(502, s.setDone('task:c', true));
    w.techoDown = false;
    assert.deepStrictEqual((await s.view()).failed, []);

    // Cocher et décocher.
    v = await s.setDone('task:c', true);
    assert.deepStrictEqual(
        [ids(v.todo), ids(v.done).sort()],
        [[], ['task:a', 'task:c']],
    );
    v = await s.setDone('task:c', false);
    assert.deepStrictEqual(ids(v.todo), ['task:c']);
    // Une lecture partie avant la coche et rendue après se reconnaît.
    let answer!: () => void;
    w.reading = () => {
        w.reading = undefined;
        return new Promise<void>((r) => (answer = r));
    };
    const slow = s.view();
    w.now = at(6, 9, 1);
    const ticked = await s.setDone('task:c', true);
    w.now = at(6, 9, 2);
    answer();
    assert.deepStrictEqual(
        [(await slow).readAt, ticked.readAt],
        [at(6, 9).getTime(), at(6, 9, 1).getTime()],
    );
    await assert.rejects(s.setDone('task:gone', true), PointNotFound);
    await assert.rejects(s.setDone('mail:nope', true), PointNotFound);
}

async function handled(): Promise<void> {
    const { w, start } = world();
    const s = start();
    w.mails = [mail({ mailId: 'm', ask: 'Réponds', at: at(5, 9).getTime() })];
    w.held = [held({ key: 'h', importance: 'utile', at: at(5, 9).getTime() })];
    w.events = [event({ id: 'e' })];
    await s.refresh();
    let v = await s.setDone('mail:m', true);
    assert.deepStrictEqual(
        [ids(v.todo), ids(v.done)],
        [['held:koya:h'], ['mail:m']],
    );
    // Traité : il ne revient ni au point suivant, ni après un redémarrage.
    v = await start().refresh();
    assert.deepStrictEqual(
        [ids(v.todo), ids(v.done)],
        [['held:koya:h'], ['mail:m']],
    );
    const s2 = start();
    v = await s2.setDone('mail:m', false);
    assert.deepStrictEqual(
        [ids(v.todo).sort(), ids(v.done)],
        [['held:koya:h', 'mail:m'], []],
    );
    // Un retenu traité est réglé pour les moments aussi ; décoché, il revient.
    const [h] = w.held;
    v = await s2.setDone('held:koya:h', true);
    assert.deepStrictEqual(
        [s2.isSettled(h), ids(v.done)],
        [true, ['held:koya:h']],
    );
    v = await s2.setDone('held:koya:h', false);
    assert.strictEqual(s2.isSettled(h), false);
    assert.ok(ids((await s2.refresh()).todo).includes('held:koya:h'));
    await refused(400, s2.setDone('event:k:e', true));

    // Le même mail, vu aussi par la secrétaire : une ligne, traitée d'un coup,
    // et il ne revient pas par l'autre source.
    w.held = [
        held({ source: 'mail', key: 'mail-notify-n', importance: 'utile' }),
    ];
    w.mails.push(mail({ mailId: 'n', subject: 'Autre', ask: 'Signe' }));
    v = await s2.refresh();
    assert.deepStrictEqual(ids(v.todo).sort(), ['mail:m', 'mail:n']);
    v = await s2.setDone('mail:n', true);
    assert.strictEqual(s2.isSettled(w.held[0]), true);
    w.mails.pop();
    v = await s2.refresh();
    assert.deepStrictEqual(ids(v.todo), ['mail:m']);

    // Traité pendant que le point se refait : il ne réapparaît pas.
    w.during = async () => {
        w.during = undefined;
        await s2.setDone('mail:m', true);
    };
    v = await s2.refresh();
    assert.deepStrictEqual(
        [ids(v.todo), ids(v.done).includes('mail:m')],
        [[], true],
    );
}

async function clear(): Promise<void> {
    const { w, start } = world();
    const s = start();
    w.cards = [card({ id: 't', dueDate: '2026-03-06' })];
    w.mails = [mail({ mailId: 'm', ask: 'Réponds', at: at(5, 9).getTime() })];
    w.held = [
        held({ key: 'h', importance: 'utile', at: at(5, 9).getTime() }),
        ...Array.from({ length: 7 }, (_, i) =>
            held({
                key: `x${i}`,
                importance: 'urgent',
                at: at(5, 9).getTime(),
            }),
        ),
    ];
    w.events = [event({ id: 'board', title: 'Comité', date: '2026-03-10' })];
    w.reply =
        '{"suggest":[{"for":"e1","title":"Préparer","date":"2026-03-09"}]}';
    let v = await s.refresh();
    assert.strictEqual(v.suggestions.length, 1);

    // Refait depuis que la page l'a lu : rien n'est effacé, le nouveau est rendu.
    const seen = { at: v.at!, ids: ids([...v.todo, ...v.upcoming]) };
    w.now = at(6, 9, 1);
    await s.refresh();
    v = await s.clear(seen);
    assert.deepStrictEqual(
        [v.at, v.todo.length],
        [w.now.getTime(), seen.ids.length - 1],
    );
    assert.strictEqual(s.isSettled(w.held[0]), false);

    // Ce que l'écran ne montrait pas n'est ni effacé ni refusé.
    v = await s.clear({
        at: v.at!,
        ids: ids(v.todo).filter((id) => id !== 'held:koya:x6'),
    });
    assert.deepStrictEqual([v.at, v.todo, v.suggestions], [null, [], []]);
    assert.strictEqual((await start().view()).at, null, 'reste vide');
    assert.ok((await start().view()).aside > 0, 'peut être repris');
    assert.deepStrictEqual(
        w.held.filter((e) => !s.isSettled(e)).map((e) => e.key),
        ['x6'],
    );
    v = await s.refresh();
    assert.deepStrictEqual(ids(v.todo), ['held:koya:x6']);
    assert.strictEqual(v.aside, seen.ids.length - 2);
    assert.strictEqual(v.suggestions.length, 1);

    // Refait aussitôt : il laisse de côté, le dit, et ne repropose pas.
    await wipe(s);
    v = await s.refresh();
    assert.deepStrictEqual([v.todo, v.suggestions], [[], []]);
    assert.strictEqual(v.aside, seen.ids.length);
    // Tout reprendre, retenus compris.
    v = await s.refresh({ all: true });
    for (const id of ['task:t', 'mail:m', 'held:koya:h', 'held:koya:x6'])
        assert.ok(ids(v.todo).includes(id), id);
    assert.strictEqual(v.aside, 0);
    // Un point vide effacé ne laisse rien à reprendre, ce qui est traité non plus.
    const { w: w2, start: start2 } = world();
    const s2 = start2();
    w2.mails = [mail({ mailId: 'm', ask: 'Réponds' })];
    await s2.refresh();
    await s2.setDone('mail:m', true);
    assert.deepStrictEqual(
        [(await wipe(s2)).at, (await s2.view()).aside],
        [null, 0],
    );
    assert.deepStrictEqual(
        v.suggestions,
        [],
        'une suggestion refusée le reste',
    );

    // Le lendemain, la tâche encore ouverte revient, pas le mail.
    await wipe(s);
    w.now = at(7, 9);
    v = await s.refresh();
    assert.ok(ids(v.todo).includes('task:t'));
    assert.ok(!ids(v.todo).includes('mail:m'));
}

async function suggestions(): Promise<void> {
    const { w, start } = world();
    let s = start();
    w.cards = [card({ id: 'u', title: 'Relire le contrat' })];
    w.events = [event({ id: 'board', title: 'Comité', date: '2026-03-10' })];
    w.reply =
        '{"suggest":[{"for":"e1","title":"Préparer le comité","date":"2026-03-08"},{"for":"t1","date":"2026-03-09"}]}';
    let v = await s.refresh();
    const [create, date] = v.suggestions;
    assert.deepStrictEqual([create.kind, date.kind], ['create', 'date']);

    // Non tranchée : elle reste, sans être redemandée ni doublée.
    v = await s.refresh();
    assert.deepStrictEqual(ids(v.suggestions), [create.id, date.id]);

    // Techō en échec : la suggestion reste à trancher.
    w.techoDown = true;
    await refused(502, s.decide(create.id, true));
    await refused(502, s.decide(date.id, true));
    w.techoDown = false;
    assert.strictEqual((await s.view()).suggestions.length, 2);

    // Double tap : une seule carte.
    w.writes = [];
    const two = await Promise.allSettled([
        s.decide(create.id, true),
        s.decide(create.id, true),
    ]);
    assert.deepStrictEqual(two.map((r) => r.status).sort(), [
        'fulfilled',
        'rejected',
    ]);
    assert.deepStrictEqual(w.writes, [
        `create Préparer le comité 2026-03-08 yui:point:${create.id}`,
    ]);
    v = await s.view();
    assert.deepStrictEqual(ids(v.suggestions), [date.id]);
    assert.deepStrictEqual(
        v.changes.map((c) => c.label),
        ['Ajoutée : Préparer le comité, dimanche'],
    );

    // Dater la tâche, puis annuler : elle redevient sans date.
    v = await s.decide(date.id, true);
    assert.strictEqual(
        w.cards.find((c) => c.id === 'u')!.dueDate,
        '2026-03-09',
    );
    assert.strictEqual(v.changes[0].label, 'Relire le contrat : pour lundi');
    s = start();
    v = await s.undo(v.changes[0].id);
    assert.strictEqual(w.cards.find((c) => c.id === 'u')!.dueDate, null);
    // Annuler la création : la carte est supprimée pour de bon, donc jamais si
    // elle a bougé depuis dans Techō.
    const made = w.cards[1];
    for (const patch of [
        { body: 'Salle 4' },
        { title: 'Autre' },
        { tags: ['client'] },
        { dueDate: '2026-03-12' },
        { state: 'done' as const },
    ]) {
        w.cards[1] = { ...made, ...patch };
        await refused(409, s.undo(v.changes[0].id));
        assert.strictEqual(w.cards.length, 2, JSON.stringify(patch));
    }
    w.cards[1] = made;
    v = await s.undo(v.changes[0].id);
    assert.deepStrictEqual([w.cards.map((c) => c.id), v.changes], [['u'], []]);
    await assert.rejects(s.undo('nope'), PointNotFound);

    // Tranchée, elle ne revient jamais ; refusée non plus.
    assert.deepStrictEqual((await s.refresh()).suggestions, []);
    w.events = [event({ id: 'other', title: 'Oral', date: '2026-03-10' })];
    v = await s.refresh();
    assert.strictEqual(v.suggestions.length, 1);
    w.writes = [];
    v = await s.decide(v.suggestions[0].id, false);
    assert.deepStrictEqual([v.suggestions, w.writes, v.changes], [[], [], []]);
    assert.deepStrictEqual((await s.refresh()).suggestions, []);

    // Datée ou finie dans Techō depuis : rien n'est écrasé, elle disparaît.
    for (const patch of [
        { dueDate: '2026-03-20' },
        { state: 'done' as const, doneAt: w.now.getTime() },
    ]) {
        const id = `v${w.cards.length}`;
        w.cards.push(card({ id, title: 'Choisir le lieu' }));
        w.reply = (prompt) =>
            JSON.stringify({
                suggest: [
                    {
                        for: nameIn(prompt, 'Choisir le lieu (sans date)'),
                        date: '2026-03-09',
                    },
                ],
            });
        v = await s.refresh();
        assert.strictEqual(v.suggestions[0]?.title, 'Choisir le lieu');
        w.cards[w.cards.length - 1] = { ...w.cards.at(-1)!, ...patch };
        w.writes = [];
        await refused(409, s.decide(v.suggestions[0].id, true));
        assert.deepStrictEqual(w.writes, []);
        assert.deepStrictEqual((await s.view()).suggestions, []);
    }
}

async function tell(): Promise<void> {
    const { w, start } = world();
    const s = start();
    let n = 0;
    const say = (text: string, key = `k${++n}`) => s.tell(text, key);
    w.cards = [
        card({ id: 'a', title: 'Envoyer le devis', dueDate: '2026-03-06' }),
        card({ id: 'b', title: 'Appeler le garage', dueDate: '2026-03-06' }),
    ];
    w.mails = [mail({ mailId: 'm', ask: 'Réponds', at: at(5, 9).getTime() })];
    await s.refresh();
    w.writes = [];
    w.reply = JSON.stringify({
        ops: [
            { do: 'done', id: 't1' },
            { do: 'change', id: 't2', date: '2026-03-10' },
            { do: 'add', title: 'Payer', date: '2026-03-07', time: '14:00' },
            { do: 'done', id: 'm1' },
            { do: 'add', title: 'Trop tard', date: '2026-03-01' },
        ],
    });
    let v = await say('Devis envoyé, le garage attendra mardi');
    assert.match(w.prompts.at(-1)!, /Devis envoyé, le garage attendra mardi/);
    assert.deepStrictEqual(w.writes, [
        'complete a true',
        'update b {"dueDate":"2026-03-10"}',
        'create Payer 2026-03-07 undefined',
    ]);
    // La dernière demande en tête, chacune annulable.
    const labels = v.changes.map((c) => c.label);
    assert.deepStrictEqual(labels, [
        'Traité : Réponds',
        'Ajoutée : Payer, demain 14:00',
        'Appeler le garage : pour mardi',
        'Faite : Envoyer le devis',
    ]);
    assert.deepStrictEqual(v.told.changes.sort(), ids(v.changes).sort());
    assert.deepStrictEqual(v.told.errors, [
        'Trop tard : date déjà passée (2026-03-01)',
    ]);
    assert.deepStrictEqual(ids(v.done).sort(), ['mail:m', 'task:a']);
    for (const c of v.changes) v = { ...(await s.undo(c.id)), told: v.told };
    assert.deepStrictEqual(
        w.cards.map((c) => [c.id, c.state, c.dueDate]),
        [
            ['a', 'open', '2026-03-06'],
            ['b', 'open', '2026-03-06'],
        ],
    );
    assert.deepStrictEqual([v.changes, v.done], [[], []]);

    // Annuler ne touche que ce que la phrase avait changé, et rien de ce qui a
    // bougé depuis dans Techō.
    const b = () => w.cards.find((c) => c.id === 'b')!;
    const patchB = (over: Partial<TechoCard>) => {
        w.cards = w.cards.map((c) => (c.id === 'b' ? { ...c, ...over } : c));
    };
    w.reply =
        '{"ops":[{"do":"change","id":"t2","date":"2026-03-10","urgent":true}]}';
    v = await say('Le garage, mardi, urgent');
    patchB({ dueDate: '2026-03-12' });
    await refused(409, s.undo(v.changes[0].id));
    assert.deepStrictEqual([b().dueDate, b().tags], ['2026-03-12', ['urgent']]);
    patchB({
        dueDate: '2026-03-10',
        tags: ['urgent', 'voiture'],
        body: 'Lyon',
    });
    v = { ...(await s.undo(v.changes[0].id)), told: v.told };
    assert.deepStrictEqual(
        [b().dueDate, b().tags, b().body, v.changes],
        ['2026-03-06', ['voiture'], 'Lyon', []],
    );
    // Annulée dans Techō depuis qu'il l'a dite faite : elle n'y est pas rouverte.
    w.reply = '{"ops":[{"do":"done","id":"t2"}]}';
    v = await say('Garage appelé');
    patchB({ state: 'canceled' });
    await refused(409, s.undo(v.changes[0].id));
    patchB({ state: 'done' });
    v = { ...(await s.undo(v.changes[0].id)), told: v.told };
    assert.deepStrictEqual([b().state, v.changes], ['open', []]);

    // Une tâche supprimée entre-temps n'arrête pas la suite, et se dit.
    w.during = async () => {
        w.during = undefined;
        w.cards = w.cards.filter((c) => c.id !== 'a');
    };
    w.reply = '{"ops":[{"do":"done","id":"t1"},{"do":"done","id":"t2"}]}';
    v = await say('Tout est fait');
    assert.deepStrictEqual(v.told.errors, [
        'Envoyer le devis : Tâche introuvable dans Techō',
    ]);
    assert.strictEqual(v.told.changes.length, 1);

    // Rien compris : rien d'écrit, et ce qui manque.
    w.writes = [];
    w.reply = '{"ops":[],"question":"Lequel des deux devis ?"}';
    v = await say('Le devis', 'devis');
    assert.deepStrictEqual(v.told, {
        key: 'devis',
        changes: [],
        errors: [],
        question: 'Lequel des deux devis ?',
    });
    // LLM muet, réponse illisible, Techō muet : une erreur, rien d'écrit.
    for (const reply of [new Error('muet'), 'Bien sûr !']) {
        w.reply = reply;
        await assert.rejects(say('x'), PointActionError);
    }
    w.techoDown = true;
    // Le détail technique va au journal, pas à l'écran.
    await assert.rejects(
        say('x', 'x'),
        new PointActionError("Techō n'a pas pu le faire, réessaie", 502),
    );
    assert.deepStrictEqual(w.writes, []);

    // Renvoyée parce que la réponse s'est perdue, une phrase ne se fait qu'une
    // fois, même si la première court encore ; toute page porte la réponse.
    // Celle qui a échoué se retente.
    w.techoDown = false;
    w.cards = [];
    w.reply = '{"ops":[{"do":"add","title":"Appeler Paul"}]}';
    const asked = w.prompts.length;
    const [first, again] = await Promise.all([
        say('Appeler Paul', 'x'),
        say('Appeler Paul', 'x'),
    ]);
    await say('Appeler Paul', 'x');
    assert.deepStrictEqual(
        [w.prompts.length, w.cards.length],
        [asked + 1, 1],
        'une seule carte',
    );
    assert.strictEqual(first.told.changes.length, 1);
    assert.deepStrictEqual(
        [again.told, (await s.view()).told],
        [first.told, first.told],
    );
    await say('Appeler Paul', 'autre');
    assert.strictEqual(w.cards.length, 2, 'redite exprès');
}

async function files(): Promise<void> {
    const { w, start } = world();
    for (const text of [
        '{"point":',
        'null',
        '[]',
        '{"point":3,"marks":4,"changes":{}}',
    ]) {
        fs.mkdirSync(path.dirname(FILE), { recursive: true });
        fs.writeFileSync(FILE, text);
        const v = await start().view();
        assert.deepStrictEqual([v.at, v.changes], [null, []], text);
    }
    w.cards = [card({ id: 'a', dueDate: '2026-03-06' })];
    const v = await start().refresh();
    assert.deepStrictEqual(ids(v.todo), ['task:a']);
}

async function morning(): Promise<void> {
    const { w, start } = world();
    const s = start();
    const wake = { at: at(6, 6, 30).getTime(), afterMin: 5 };
    w.cards = [card({ id: 'a', dueDate: '2026-03-06' })];
    w.now = at(6, 6);
    await s.morning(wake);
    assert.strictEqual((await s.view()).at, null, 'pas avant le réveil');
    w.now = at(6, 6, 35);
    await s.morning(wake);
    assert.strictEqual((await s.view()).at, w.now.getTime());
    // Une fois par jour, même après « Effacer » et un redémarrage.
    await wipe(s);
    w.now = at(6, 12);
    const again = start();
    await again.morning(wake);
    assert.strictEqual((await again.view()).at, null);
    w.now = at(7, 9);
    await again.morning(null);
    assert.strictEqual((await again.view()).at, w.now.getTime());
}

async function outage(): Promise<void> {
    // Refait pendant une panne : ce que le dernier point savait reste, nommé.
    const { w, start } = world();
    const s = start();
    w.cards = [card({ id: 'a', dueDate: '2026-03-06' })];
    w.events = [event({ id: 'e', date: '2026-03-07' })];
    await s.refresh();
    w.techoDown = w.agendaDown = true;
    let v = await s.refresh();
    assert.deepStrictEqual(
        [ids(v.todo), ids(v.upcoming), v.failed],
        [['task:a'], ['event:k:e'], ['tâches', 'agenda']],
    );
    // Lecture partielle : le connu manquant reste aussi, le reste est relu.
    w.techoDown = w.agendaDown = false;
    w.agendaPartial = true;
    w.events = [event({ id: 'f', date: '2026-03-07' })];
    v = await s.refresh();
    assert.deepStrictEqual(ids(v.upcoming).sort(), ['event:k:e', 'event:k:f']);
    assert.deepStrictEqual(v.failed, ['agenda']);
    // Une source qui ne répond plus se nomme à chaque lecture, et plus dès
    // qu'elle répond, sans refaire le point.
    w.agendaPartial = false;
    w.agendaLate = w.mailsLate = true;
    const calls = w.prompts.length;
    assert.deepStrictEqual((await s.view()).failed, ['agenda', 'mails']);
    w.agendaLate = w.mailsLate = false;
    assert.deepStrictEqual((await s.view()).failed, []);
    assert.strictEqual(w.prompts.length, calls);
}

async function voice(): Promise<void> {
    const { w, start } = world();
    const s = start();
    w.cards = [card({ id: 'a', title: 'Payer', dueDate: '2026-03-06' })];
    // Pas de point, un point récent, un point de plus de 15 minutes, effacé.
    assert.match(await s.text(), /Payer, aujourd'hui/);
    await s.text();
    assert.strictEqual(w.prompts.length, 1);
    w.now = at(6, 9, 16);
    await s.text();
    assert.strictEqual(w.prompts.length, 2);
    await wipe(s);
    assert.match(await s.text(), /1 élément effacé/);
    assert.strictEqual(w.prompts.length, 2, 'rien à ranger, aucun appel');

    // Un retenu lu à voix haute n'est plus à dire ; au-delà de huit, si.
    assert.deepStrictEqual(w.told, []);
    w.held = [
        held({ source: 'mail', key: 'mail-notify-n', importance: 'urgent' }),
        ...Array.from({ length: 9 }, (_, i) =>
            held({
                key: `h${i}`,
                importance: 'utile',
                at: at(6, 8, 59 - i).getTime(),
            }),
        ),
    ];
    w.mails = [mail({ mailId: 'n', notify: true })];
    w.now = at(6, 10);
    await s.text();
    assert.deepStrictEqual(w.told, [
        'mail:mail-notify-n',
        ...Array.from({ length: 7 }, (_, i) => `koya:h${i}`),
    ]);
}

(async () => {
    try {
        await build();
        await since();
        await follow();
        await handled();
        await clear();
        await suggestions();
        await tell();
        await files();
        await morning();
        await outage();
        await voice();
        console.log('service.test.ts ok');
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})();
