// Le point unique : fait à la demande et le matin, relu à chaque lecture. Il ne
// parle pas et ne notifie pas. Journal : des nombres, jamais un contenu.

import Logger from '../../logger';
import type { AgendaItem } from '../../input/routes/calendar';
import type { NowContext } from '../now/model';
import type { Event } from '../proactive/events';
import type { MailDecision } from '../proactive/mail/journal';
import { daysBetween, localYmd } from '../schedule/dayPlan';
import {
    techoWebUrl,
    type TechoCard,
    type TechoCardInput,
    type TechoCardPatch,
} from '../techo/cards';
import type { TechoResult } from '../techo/client';
import { withDeadline } from '../widgets/provider';
import {
    CHANGES_MAX,
    createdLabel,
    isIntact,
    newChange,
    patchedLabel,
    undoPatch,
    type Change,
    type Undo,
} from './changes';
import {
    composeUser,
    parseChoices,
    POINT_SYSTEM,
    SUGGEST_MAX,
    type Choices,
    type ComposeInput,
    type Suggestion,
} from './compose';
import { clearItems, handleItem, isMuted, purgeMarks, unhandle } from './marks';
import { byDefault, type Point, type PointItem, type PointKind } from './model';
import { morningDue, type Wake } from './morning';
import {
    eventItems,
    heldItems,
    mailItems,
    taskItems,
    uniqueItems,
} from './select';
import { loadPointState, savePointState, type PointState } from './store';
import { syncPoint, type Fresh } from './sync';
import { parseOps, TELL_SYSTEM, tellUser, type Op } from './tell';
import { pointText, renderPoint, SPOKEN_MAX, type PointView } from './view';

const DAY_MS = 86_400_000;
const AHEAD_DAYS = 7;
const DONE_MAX_DAYS = 7;
const DECIDED_DAYS = 60;
const LINKED_MAX = 5;
/** Lecture d'un point (widgets, page) ; au-delà, la dernière valeur connue. */
const VIEW_READ_MS = 2000;
const BUILD_READ_MS = 8000;
const LLM_MS = 25_000;
const SPOKEN_FRESH_MS = 15 * 60_000;
const TICK_MS = 60_000;

export interface PointDeps {
    /** Cartes ouvertes et faites. */
    cards: () => Promise<TechoResult<TechoCard[]>>;
    /** Lève si l'agenda est illisible ; `complete` false s'il l'est en partie ;
     *  `late` : une de ses sources ne répond plus. */
    agenda: (
        from: string,
        days: number,
    ) => Promise<{ events: AgendaItem[]; complete: boolean; late: boolean }>;
    /** `late` : la boîte n'est plus relevée. */
    mails: () => { decisions: MailDecision[]; late: boolean };
    held: () => Event[];
    /** Retenus dits à voix haute, par `source:key` : plus à dire ailleurs. */
    told: (keys: string[]) => void;
    contexts: (now: Date) => NowContext[];
    complete: (system: string, user: string) => Promise<string>;
    techo: {
        get: (id: string) => Promise<TechoResult<TechoCard>>;
        create: (input: TechoCardInput) => Promise<TechoResult<TechoCard>>;
        update: (
            id: string,
            patch: TechoCardPatch,
        ) => Promise<TechoResult<TechoCard>>;
        complete: (id: string, done: boolean) => Promise<TechoResult<unknown>>;
        remove: (id: string) => Promise<TechoResult<null>>;
    };
    now?: () => Date;
}

export class PointNotFound extends Error {}
export class PointActionError extends Error {
    constructor(message: string, public status: 400 | 409 | 502 | 503) {
        super(message);
    }
}

/** Ce qu'un écran montre du point. */
export interface Seen {
    /** `at` du point affiché. */
    at: number;
    /** Éléments et suggestions affichés. */
    ids: string[];
}

/** Ce que Yui a fait d'une phrase de Jérémy. */
export interface Told {
    /** Celle de la phrase, choisie par l'app. */
    key: string;
    /** Identifiants dans `changes`. */
    changes: string[];
    errors: string[];
    question: string | null;
}

export interface PointPage extends PointView {
    /** Début de la lecture : de deux pages, la plus récente fait foi. */
    readAt: number;
    changes: Array<Pick<Change, 'id' | 'at' | 'label'>>;
    /** Réponse à la dernière phrase, si l'app l'a manquée. */
    told: Told | null;
    /** Techō dans le navigateur ; null si non configuré. */
    techoUrl: string | null;
}

function unwrap<T>(r: TechoResult<T>): T {
    if (r.ok) return r.value;
    if (r.reason === 'missing') throw new PointNotFound(r.message);
    if (r.reason === 'off') throw new PointActionError(r.message, 503);
    // « HTTP 500 », « Techō injoignable » : au journal, pas à l'écran.
    Logger.warn(`[point] ${r.message.split(' : ')[0]}`);
    throw new PointActionError("Techō n'a pas pu le faire, réessaie", 502);
}

const heldKeys = (items: PointItem[]): string[] =>
    items
        .flatMap((i) => i.ids)
        .filter((id) => id.startsWith('held:'))
        .map((id) => id.slice('held:'.length));

export class PointService {
    private state: PointState = loadPointState();
    private building: Promise<PointPage> | null = null;
    private telling: { key: string; told: Promise<Told> } | null = null;
    private told: Told | null = null;
    private timer: NodeJS.Timeout | null = null;

    constructor(private deps: PointDeps) {}

    private now(): Date {
        return this.deps.now?.() ?? new Date();
    }

    private save(patch: Partial<PointState> = {}): void {
        this.state = { ...this.state, ...patch };
        savePointState(this.state);
    }

    private async read(from: string, ms: number): Promise<Fresh> {
        const days = daysBetween(from, localYmd(this.now())) + AHEAD_DAYS + 1;
        const [cards, agenda, mails, held] = await Promise.all([
            withDeadline(async () => unwrap(await this.deps.cards()), ms),
            withDeadline(() => this.deps.agenda(from, days), ms),
            withDeadline(async () => this.deps.mails(), ms),
            withDeadline(async () => this.deps.held(), ms),
        ]);
        return {
            cards,
            events: agenda?.events ?? null,
            eventsComplete: agenda?.complete ?? false,
            eventsLate: agenda?.late ?? false,
            mails: mails?.decisions ?? null,
            mailsLate: mails?.late ?? false,
            held,
        };
    }

    async view(): Promise<PointPage> {
        const readAt = this.now().getTime();
        if (this.state.point) {
            const fresh = await this.read(localYmd(this.now()), VIEW_READ_MS);
            // Effacé ou refait pendant la lecture : l'état du moment fait foi.
            const p = this.state.point;
            const point =
                p && syncPoint(p, fresh, this.state.marks, this.now());
            if (JSON.stringify(point) !== JSON.stringify(p))
                this.save({ point });
        }
        const now = this.now();
        const { point, marks, changes } = this.state;
        const page = renderPoint(point, this.deps.contexts(now), now);
        return {
            ...page,
            // Sans point : ce qui a été effacé, et qu'on peut reprendre.
            aside: point
                ? page.aside
                : Object.values(marks).filter((m) => !m.handled).length,
            readAt,
            changes: changes.map(({ id, at, label }) => ({ id, at, label })),
            told: this.told,
            techoUrl: techoWebUrl(),
        };
    }

    /** Refait le point ; `all` reprend aussi ce qui a été effacé. */
    refresh(opts: { all?: boolean } = {}): Promise<PointPage> {
        if (this.building && !opts.all) return this.building;
        const run: Promise<PointPage> = (this.building ?? Promise.resolve())
            .catch(() => undefined)
            .then(() => this.build(opts.all === true))
            .finally(() => {
                if (this.building === run) this.building = null;
            });
        this.building = run;
        return run;
    }

    /** « Fait » part du dernier « Effacer » ou du dernier point d'un autre jour. */
    private border(now: Date): { since: number; previousAt: number | null } {
        const { lastAt, clearedAt, point } = this.state;
        const previousAt =
            lastAt !== null && localYmd(new Date(lastAt)) < localYmd(now)
                ? lastAt
                : this.state.previousAt;
        const since =
            Math.max(clearedAt ?? 0, previousAt ?? 0) ||
            (point?.since ?? now.getTime() - DAY_MS);
        return {
            since: Math.max(since, now.getTime() - DONE_MAX_DAYS * DAY_MS),
            previousAt,
        };
    }

    private async build(all: boolean): Promise<PointPage> {
        const started = this.now();
        const fresh = await this.read(
            localYmd(new Date(this.border(started).since)),
            BUILD_READ_MS,
        );
        // Source illisible, même en partie : ce que le dernier point en savait.
        const known = (kind: PointKind) =>
            (this.state.point?.items ?? []).filter((i) => i.kind === kind);
        const candidates = uniqueItems([
            ...(fresh.cards ? taskItems(fresh.cards, started) : known('task')),
            ...(fresh.events ? eventItems(fresh.events, started) : []),
            ...(fresh.eventsComplete ? [] : known('event')),
            ...(fresh.held ? heldItems(fresh.held) : known('held')),
            ...(fresh.mails ? mailItems(fresh.mails, started) : known('mail')),
        ]);
        if (all)
            this.save({
                marks: Object.fromEntries(
                    Object.entries(this.state.marks).filter(
                        ([, m]) => m.handled,
                    ),
                ),
            });

        const visible = (i: PointItem) =>
            !isMuted(i, this.state.marks, this.now());
        const choices = await this.choose({
            items: candidates.filter(visible),
            contexts: this.deps.contexts(started),
            now: started,
            decided: (ids) => this.isDecided(ids),
        });

        // Relu après le rangement : effacé ou traité entre-temps, il est parti.
        const items = candidates.filter(visible);
        const drop = new Set(choices?.drop);
        const links = choices?.links ?? {};
        // Ce que le rangement a oublié suit, dans l'ordre par défaut : seul ce
        // qui arrivera après le point lui est inconnu.
        const order = [
            ...new Set([
                ...(choices?.order ?? []),
                ...[...items].sort(byDefault(started)).map((i) => i.id),
            ]),
        ];
        const linked = items
            .filter((i) => i.linkedOnly && links[i.id])
            .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
            .slice(0, LINKED_MAX);
        const now = this.now();
        const { since, previousAt } = this.border(now);
        const draft: Point = {
            at: now.getTime(),
            since,
            items: [
                ...items.filter(
                    (i) => i.must || (!i.linkedOnly && !drop.has(i.id)),
                ),
                ...linked,
            ],
            done: [],
            order,
            links,
            suggestions: [
                ...(this.state.point?.suggestions ?? []),
                ...(choices?.suggest ?? []),
            ].slice(0, SUGGEST_MAX),
            undated: this.state.point?.undated ?? 0,
            aside: candidates.filter(
                (i) =>
                    !visible(i) &&
                    !i.ids.some((id) => this.state.marks[id]?.handled),
            ).length,
            failed: [],
        };
        // Faits, pannes, tâches sans date et suggestions périmées : même
        // relecture que toutes les suivantes.
        const point = syncPoint(draft, fresh, this.state.marks, now);
        const old = now.getTime() - DECIDED_DAYS * DAY_MS;
        this.save({
            point,
            lastAt: now.getTime(),
            previousAt,
            marks: purgeMarks(this.state.marks, candidates, now),
            decided: Object.fromEntries(
                Object.entries(this.state.decided).filter(([, at]) => at > old),
            ),
        });
        Logger.info(
            `[point] fait en ${now.getTime() - started.getTime()} ms : ` +
                `${candidates.length} lus, ${point.items.length} montrés, ` +
                `rangement ${choices ? 'ok' : 'par défaut'}` +
                (point.failed.length
                    ? `, illisible : ${point.failed.join(' ')}`
                    : ''),
        );
        return this.view();
    }

    private isDecided(ids: string[]): boolean {
        return (
            ids.some((id) => this.state.decided[id] !== undefined) ||
            (this.state.point?.suggestions ?? []).some((s) =>
                s.source.ids.some((id) => ids.includes(id)),
            )
        );
    }

    private async choose(input: ComposeInput): Promise<Choices | null> {
        if (!input.items.length) return null;
        const { text, alias } = composeUser(input);
        const raw = await withDeadline(
            () => this.deps.complete(POINT_SYSTEM, text),
            LLM_MS,
        );
        return raw === null ? null : parseChoices(raw, input, alias);
    }

    /** Vide le point que montrait l'écran. Refait depuis, il reste entier : rien
     *  ne s'efface sans avoir été vu, le reste reviendra au point suivant. */
    async clear(seen: Seen): Promise<PointPage> {
        const now = this.now();
        const { point, marks, decided } = this.state;
        const shown = (x: { id: string }) => seen.ids.includes(x.id);
        if (point?.at === seen.at)
            this.save({
                point: null,
                clearedAt: now.getTime(),
                marks: clearItems(marks, point.items.filter(shown), now),
                decided: {
                    ...decided,
                    ...this.decision(point.suggestions.filter(shown), now),
                },
            });
        return this.view();
    }

    private decision(list: Suggestion[], now: Date): Record<string, number> {
        return Object.fromEntries(
            list.flatMap((s) => s.source.ids.map((id) => [id, now.getTime()])),
        );
    }

    /** Coche ou décoche : une tâche dans Techō, un mail ou un retenu ici. */
    async setDone(id: string, done: boolean): Promise<PointPage> {
        if (id.startsWith('task:')) {
            unwrap(await this.deps.techo.complete(id.slice(5), done));
            return this.view();
        }
        const { point, marks } = this.state;
        const item =
            point?.items.find((i) => i.id === id) ?? marks[id]?.handled;
        if (!item) throw new PointNotFound('Élément absent du point');
        if (item.kind === 'event')
            throw new PointActionError('Un rendez-vous ne se coche pas', 400);
        this.handle(item, done);
        return this.view();
    }

    /** Effacé ou traité ici : les moments n'ont plus à le dire. */
    isSettled(e: Event): boolean {
        return isMuted(heldItems([e])[0], this.state.marks, this.now());
    }

    private handle(item: PointItem, done: boolean): void {
        const { point, marks } = this.state;
        this.save({
            marks: done
                ? handleItem(marks, item, this.now())
                : unhandle(marks, item),
            // Traité, il a pu quitter le point : il y revient.
            point: point && {
                ...point,
                items: point.items.some((i) => i.id === item.id)
                    ? point.items
                    : [...point.items, item],
            },
        });
    }

    /** Note un changement annulable et rend son identifiant. */
    private record(label: string, undo: Undo): string {
        const change = newChange(label, undo, this.now());
        this.save({
            changes: [change, ...this.state.changes].slice(0, CHANGES_MAX),
        });
        return change.id;
    }

    private async addTask(input: TechoCardInput): Promise<string> {
        const card = unwrap(await this.deps.techo.create(input));
        return this.record(createdLabel(card, localYmd(this.now())), {
            kind: 'created',
            card,
        });
    }

    private async changeTask(
        before: TechoCard,
        patch: TechoCardPatch,
    ): Promise<string> {
        const card = unwrap(await this.deps.techo.update(before.id, patch));
        return this.record(patchedLabel(before, card, localYmd(this.now())), {
            kind: 'patched',
            card,
            before,
        });
    }

    /** Date une tâche encore ouverte et sans date. */
    private async dateTask(id: string, dueDate: string): Promise<string> {
        const card = unwrap(await this.deps.techo.get(id));
        if (card.state !== 'open' || card.dueDate !== null)
            throw new PointActionError(
                'Cette tâche est déjà datée ou finie dans Techō',
                409,
            );
        return this.changeTask(card, { dueDate });
    }

    private setSuggestions(f: (list: Suggestion[]) => Suggestion[]): void {
        const { point } = this.state;
        if (point)
            this.save({
                point: { ...point, suggestions: f(point.suggestions) },
            });
    }

    /** Accepte ou refuse une suggestion ; tranchée, elle ne revient pas. */
    async decide(id: string, accept: boolean): Promise<PointPage> {
        const now = this.now();
        const s = this.state.point?.suggestions.find(
            (x) => x.id === id && x.date >= localYmd(now),
        );
        if (!s)
            throw new PointNotFound(
                'Proposition introuvable, déjà tranchée ou passée',
            );
        // Retirée d'abord : un double tap n'en trouve plus.
        this.setSuggestions((list) => list.filter((x) => x.id !== id));
        try {
            if (accept && s.kind === 'create')
                await this.addTask({
                    title: s.title,
                    dueDate: s.date,
                    originRef: `yui:point:${s.id}`,
                });
            else if (accept)
                await this.dateTask(s.source.id.slice('task:'.length), s.date);
        } catch (e) {
            this.setSuggestions((list) => [s, ...list]);
            throw e;
        }
        this.save({
            decided: { ...this.state.decided, ...this.decision([s], now) },
        });
        return this.view();
    }

    /** « J'ai fait…, je vais faire… » : coche, crée, décale dans Techō. Renvoyée
     *  avec la même clé (réponse perdue), une phrase ne se fait pas deux fois. */
    async tell(text: string, key: string): Promise<PointPage & { told: Told }> {
        let { telling } = this;
        if (telling?.key !== key) {
            const told = this.carryOut(text, key);
            this.telling = telling = { key, told };
            // En échec, rien n'a été fait : elle peut se retenter.
            told.catch(() => {
                if (this.telling?.told === told) this.telling = null;
            });
        }
        const told = await telling.told;
        return { ...(await this.view()), told };
    }

    private async carryOut(text: string, key: string): Promise<Told> {
        const now = this.now();
        const cards = unwrap(await this.deps.cards());
        const { text: user, alias } = tellUser({
            text,
            cards,
            items: (this.state.point?.items ?? []).filter(
                (i) => i.kind === 'mail' || i.kind === 'held',
            ),
            now,
        });
        const raw = await withDeadline(
            () => this.deps.complete(TELL_SYSTEM, user),
            LLM_MS,
        );
        const said = raw === null ? null : parseOps(raw, alias, now);
        if (!said)
            throw new PointActionError(
                "Je n'ai pas réussi à lire ta phrase, réessaie",
                502,
            );
        const told: Told = {
            key,
            changes: [],
            errors: said.refused,
            question: said.question,
        };
        for (const op of said.ops)
            try {
                told.changes.push(await this.run(op));
            } catch (e) {
                const title =
                    op.do === 'add'
                        ? op.input.title
                        : op.do === 'handled'
                        ? op.item.title
                        : op.card.title;
                told.errors.push(`${title} : ${(e as Error).message}`);
            }
        Logger.info(
            `[point] dit : ${said.ops.length} opérations, ` +
                `${told.errors.length} refusées ou en échec`,
        );
        return (this.told = told);
    }

    private async run(op: Op): Promise<string> {
        if (op.do === 'add') return this.addTask(op.input);
        if (op.do === 'change') return this.changeTask(op.card, op.patch);
        if (op.do === 'handled') {
            this.handle(op.item, true);
            return this.record(`Traité : ${op.item.title}`, {
                kind: 'handled',
                item: op.item,
            });
        }
        unwrap(await this.deps.techo.complete(op.card.id, true));
        return this.record(`Faite : ${op.card.title}`, {
            kind: 'done',
            card: op.card,
        });
    }

    async undo(id: string): Promise<PointPage> {
        const change = this.state.changes.find((c) => c.id === id);
        if (!change) throw new PointNotFound('Changement déjà annulé');
        await this.revert(change.undo);
        this.save({ changes: this.state.changes.filter((c) => c.id !== id) });
        return this.view();
    }

    /** Relit la tâche d'abord : ce que Jérémy y a changé depuis reste. */
    private async revert(u: Undo): Promise<void> {
        if (u.kind === 'handled') return this.handle(u.item, false);
        const { techo } = this.deps;
        const { id } = u.card;
        const read = await techo.get(id);
        if (!read.ok && read.reason === 'missing') return;
        const cur = unwrap(read);
        const patch =
            u.kind === 'patched' ? undoPatch(u.before, u.card, cur) : {};
        if (
            !patch ||
            (u.kind === 'created' && !isIntact(u.card, cur)) ||
            (u.kind === 'done' && cur.state === 'canceled')
        )
            throw new PointActionError(
                'Cette tâche a changé depuis dans Techō : reprends-la là-bas',
                409,
            );
        if (u.kind === 'created') unwrap(await techo.remove(id));
        else if (u.kind === 'done') {
            if (cur.state === 'done') unwrap(await techo.complete(id, false));
        } else if (Object.keys(patch).length)
            unwrap(await techo.update(id, patch));
    }

    /** Fait le point du matin s'il est dû. */
    async morning(wake: Wake): Promise<void> {
        const now = this.now();
        if (!morningDue({ now, last: this.state.morning, wake })) return;
        // Avant : un point en échec ne se relance pas chaque minute.
        this.save({ morning: localYmd(now) });
        await this.refresh();
    }

    start(wake: (date: string) => Wake): void {
        this.timer ??= setInterval(() => {
            Promise.resolve()
                .then(() => this.morning(wake(localYmd(this.now()))))
                .catch((e) =>
                    Logger.error(`[point] matin : ${(e as Error).message}`),
                );
        }, TICK_MS);
        this.timer.unref?.();
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    /** Le point en phrases, refait s'il est vieux ou effacé. */
    async text(): Promise<string> {
        const { point } = this.state;
        const old = !point || this.now().getTime() - point.at > SPOKEN_FRESH_MS;
        const page = await (old ? this.refresh() : this.view());
        const said = new Set(page.todo.slice(0, SPOKEN_MAX).map((r) => r.id));
        this.deps.told(
            heldKeys(
                (this.state.point?.items ?? []).filter((i) => said.has(i.id)),
            ),
        );
        return pointText(page);
    }
}

let current: PointService | null = null;
export function setPointService(s: PointService | null): void {
    current = s;
}
export function getPointService(): PointService | null {
    return current;
}
