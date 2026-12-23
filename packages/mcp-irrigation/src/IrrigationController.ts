// Ouvre et ferme les sorties d'arrosage, et garantit leur arrêt : la minuterie
// des vannes tient la durée elle-même, la pompe est arrêtée d'ici. Les sorties
// en marche sont notées sur disque pour être arrêtées même après un redémarrage.
import {
    IRRIGATION_CHANNELS,
    IRRIGATION_UNCERTAIN,
    MAX_IRRIGATION_SECONDS,
    isValidSeconds,
    readIrrigationActive,
    readIrrigationConfig,
    resolveOutputs,
    updateIrrigationActive,
    type AmountKey,
    type IrrigationChannel,
    type IrrigationDeviceKey,
    type IrrigationOutput,
    type OutputRole,
} from '@yui/shared';
import Logger from './logger';
import {
    TuyaNotConfiguredError,
    openTuya,
    type OpenTuya,
    type TuyaLink,
} from './tuya';

export interface OutputStatus {
    /** Identifiant de la sortie ; nom de champ lu par l'app. */
    pump: string;
    name: string;
    role: OutputRole;
    active: boolean;
    remaining_seconds: number | null;
    problem: string | null;
}

export interface StartRequest {
    target: string;
    amount?: string;
    seconds?: number;
    /** Clé d'un départ programmé : il n'est jamais envoyé deux fois. */
    run?: string;
}

/** Message déjà rédigé pour l'utilisateur. */
class IrrigationError extends Error {}

type Cancel = () => void;

export interface ControllerDeps {
    open?: OpenTuya;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    limits?: Partial<typeof LIMITS>;
    schedule?: (fn: () => Promise<void>, ms: number) => Cancel;
}

/** Délai laissé à la minuterie pour fermer elle-même avant vérification. */
const VALVE_MARGIN_MS = 5000;
/** Temps laissé à un appareil : sans limite, un seul message perdu bloquerait
 *  tous les ordres suivants, arrêt compris. L'app abandonne au bout de 8 s. */
const LIMITS = { openMs: 10_000, replyMs: 6_000, statusMs: 6_000 };
/** Une vanne radio met quelques secondes à obéir, et peut se taire un moment
 *  juste après l'ordre (23/12 : deux relectures perdues, vanne coupée à 15 s). */
const OPEN_CONFIRM_MS = 20_000;
const OPEN_CHECK_MS = 1000;
/** Borne indépendante de l'horloge, si elle recule. */
const OPEN_MAX_READS = 25;
const STOP_RETRY_MS = 10_000;
const STOP_FAST_TRIES = 30;
const STOP_SLOW_RETRY_MS = 60_000;
/** Un arrêt demandé répond avant les 45 s de l'app, puis insiste en fond. */
const STOP_TRIES = 3;
const STOP_ANSWER_MS = 15_000;

const DEVICES: IrrigationDeviceKey[] = ['pompe', 'vannes'];
const channelOf = (id: string): IrrigationChannel =>
    IRRIGATION_CHANNELS.find((c) => c.id === id) as IrrigationChannel;
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function within<T>(
    work: Promise<T>,
    ms: number,
    message: string,
): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
    });
    try {
        return await Promise.race([work, limit]);
    } finally {
        clearTimeout(timer);
    }
}

/** Une réponse qui ne parle pas de la sortie ne vaut pas « fermée ». */
function isOn(read: Record<string, unknown>, id: string): boolean {
    const v = read[channelOf(id).dps];
    if (typeof v !== 'boolean')
        throw new Error('état de la sortie absent de la réponse');
    return v;
}

export class IrrigationController {
    private readonly open: OpenTuya;
    private readonly now: () => number;
    private readonly sleep: (ms: number) => Promise<void>;
    private readonly schedule: (fn: () => Promise<void>, ms: number) => Cancel;
    private readonly limits: typeof LIMITS;
    private readonly queues = new Map<IrrigationDeviceKey, Promise<unknown>>();
    private readonly stops = new Map<string, { cancel: Cancel }>();
    /** Arrêts demandés par sortie : une ouverture plus ancienne est abandonnée. */
    private readonly stopAsked = new Map<string, number>();

    constructor(deps: ControllerDeps = {}) {
        this.open = deps.open ?? openTuya;
        this.now = deps.now ?? Date.now;
        this.limits = { ...LIMITS, ...deps.limits };
        this.sleep =
            deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
        this.schedule =
            deps.schedule ??
            ((fn, ms) => {
                const t = setTimeout(() => void fn(), ms);
                return () => clearTimeout(t);
            });
    }

    // ── Connexion ────────────────────────────────────────────────────────

    /** Une seule connexion à la fois par appareil : ils n'en acceptent guère plus. */
    private withDevice<T>(
        device: IrrigationDeviceKey,
        fn: (link: TuyaLink) => Promise<T>,
    ): Promise<T> {
        const run = async () => {
            const { openMs, replyMs } = this.limits;
            const opening = this.open(device);
            let link: TuyaLink;
            try {
                link = await within(opening, openMs, 'connexion trop longue');
            } catch (e) {
                void opening.then(
                    (late) => late.close(),
                    () => undefined,
                );
                throw e;
            }
            try {
                return await fn({
                    get: () => within(link.get(), replyMs, 'pas de réponse'),
                    set: (dps, value) =>
                        within(link.set(dps, value), replyMs, 'pas de réponse'),
                    close: () => link.close(),
                });
            } finally {
                link.close();
            }
        };
        const result = (this.queues.get(device) ?? Promise.resolve()).then(
            run,
            run,
        );
        this.queues.set(
            device,
            result.catch(() => undefined),
        );
        return result;
    }

    // ── Arrêt ────────────────────────────────────────────────────────────

    private arm(id: string, ms: number): void {
        this.stops.get(id)?.cancel();
        const entry = { cancel: () => undefined as void };
        this.stops.set(id, entry);
        entry.cancel = this.schedule(() => this.autoStop(id, entry), ms);
    }

    private disarm(id: string): void {
        this.stops.get(id)?.cancel();
        this.stops.delete(id);
        try {
            updateIrrigationActive((a) => delete a.ends[id]);
        } catch (e) {
            Logger.error(`[irrigation] suivi de ${id} : ${reason(e)}`);
        }
    }

    /**
     * Ferme des sorties d'un même appareil et rend celles qui restent ouvertes.
     * Tout se passe dans la file de l'appareil : aucune ouverture ne peut se
     * glisser entre la vérification et l'oubli de la minuterie.
     */
    private closeOutputs(
        device: IrrigationDeviceKey,
        ids: string[],
        wanted: () => boolean = () => true,
    ): Promise<string[]> {
        return this.withDevice(device, async (link) => {
            if (!wanted()) return [];
            const on = (read: Record<string, unknown>) =>
                ids.filter((id) => isOn(read, id));
            // État illisible : on envoie l'arrêt quand même.
            let left = await link
                .get()
                .then(on)
                .catch(() => ids);
            if (left.length) {
                for (const id of left)
                    await link
                        .set(channelOf(id).dps, false)
                        .catch((e) =>
                            Logger.warn(
                                `[irrigation] arrêt de ${id} : ${reason(e)}`,
                            ),
                        );
                left = on(await link.get());
            }
            for (const id of ids) if (!left.includes(id)) this.disarm(id);
            return left;
        });
    }

    /** Insiste jusqu'à ce que l'arrêt soit confirmé : la pompe n'a que Yui. */
    private async autoStop(id: string, entry: object): Promise<void> {
        const { device } = channelOf(id);
        const current = () => this.stops.get(id) === entry;
        for (let i = 1; current(); i++) {
            try {
                const left = await this.closeOutputs(device, [id], current);
                if (!left.length) return;
                Logger.warn(`[irrigation] ${id} encore ouverte, essai ${i}`);
            } catch (e) {
                Logger.warn(`[irrigation] arrêt de ${id} : ${reason(e)}`);
                if (e instanceof TuyaNotConfiguredError) return;
            }
            if (i === STOP_FAST_TRIES)
                Logger.error(
                    `[irrigation] arrêt de ${id} non confirmé après ${i} essais, nouvel essai chaque minute`,
                );
            await this.sleep(
                i < STOP_FAST_TRIES ? STOP_RETRY_MS : STOP_SLOW_RETRY_MS,
            );
        }
    }

    /** Au démarrage : reprend l'arrêt des sorties restées en marche. */
    recover(): void {
        for (const [id, endsAt] of Object.entries(
            readIrrigationActive().ends,
        )) {
            if (!channelOf(id)) continue;
            Logger.info(`[irrigation] reprise de l'arrêt de ${id}`);
            this.arm(id, Math.max(0, endsAt - this.now()));
        }
    }

    // ── Commandes ────────────────────────────────────────────────────────

    async getStatus(): Promise<OutputStatus[]> {
        const reads = new Map(
            await Promise.all(
                DEVICES.map(
                    async (d): Promise<[string, ReadResult]> => [
                        d,
                        await within(
                            this.withDevice(d, (l) => l.get()),
                            this.limits.statusMs,
                            'pas de réponse',
                        ).then(
                            (dps) => ({ dps, problem: null }),
                            (e) => ({
                                dps: {},
                                problem:
                                    e instanceof TuyaNotConfiguredError
                                        ? 'non configurée'
                                        : 'injoignable',
                            }),
                        ),
                    ],
                ),
            ),
        );
        const { ends } = readIrrigationActive();
        return readIrrigationConfig()
            .outputs.filter((o) => o.used)
            .map((o) => {
                const { device, dps } = channelOf(o.id);
                const read = reads.get(device) as ReadResult;
                const value = read.dps[dps];
                const known = typeof value === 'boolean';
                // État inconnu : lancée et pas confirmée arrêtée = en marche.
                const active = known ? value : ends[o.id] !== undefined;
                return {
                    pump: o.id,
                    name: o.name,
                    role: o.role,
                    active,
                    remaining_seconds:
                        active && ends[o.id]
                            ? Math.max(
                                  0,
                                  Math.round((ends[o.id] - this.now()) / 1000),
                              )
                            : null,
                    problem: read.problem ?? (known ? null : 'injoignable'),
                };
            });
    }

    async start({
        target,
        amount,
        seconds,
        run,
    }: StartRequest): Promise<string> {
        const cfg = readIrrigationConfig();
        const level = amount ?? 'normal';
        if (seconds === undefined && !(level in cfg.amounts))
            throw new Error(`Niveau inconnu : « ${level} ».`);
        const duration = seconds ?? cfg.amounts[level as AmountKey];
        if (!isValidSeconds(duration))
            throw new Error(
                `Durée invalide : de 1 à ${MAX_IRRIGATION_SECONDS} secondes.`,
            );
        const outputs = resolveOutputs(target, cfg, 'start');
        if (!outputs.length) throw new Error('Aucune sortie à arroser.');

        const asked = outputs.map((o) => this.stopAsked.get(o.id));
        const done: string[] = [];
        const failed: string[] = [];
        for (const [i, o] of outputs.entries()) {
            try {
                await this.openOutput(o, duration, asked[i], run);
                done.push(o.name);
            } catch (e) {
                failed.push(
                    e instanceof TuyaNotConfiguredError
                        ? e.message
                        : e instanceof IrrigationError
                        ? `${o.name} : ${e.message}`
                        : `${o.name} : l'appareil ne répond pas (${reason(
                              e,
                          )}).`,
                );
            }
        }
        const ok = done.length
            ? `${done.join(
                  ', ',
              )} : en marche pour ${duration} s, arrêt automatique.`
            : '';
        if (failed.length) throw new Error([ok, ...failed].join(' ').trim());
        return ok;
    }

    private openOutput(
        o: IrrigationOutput,
        seconds: number,
        asked: number | undefined,
        run?: string,
    ): Promise<void> {
        const { device, dps, countdownDps } = channelOf(o.id);
        const timed = !!countdownDps;
        const ms = seconds * 1000;
        const margin = timed ? VALVE_MARGIN_MS : 0;
        const uncertain = () =>
            new IrrigationError(
                timed
                    ? `${IRRIGATION_UNCERTAIN}, l'appareil ne répond pas : sa minuterie doit la fermer au bout de ${seconds} s.`
                    : `${IRRIGATION_UNCERTAIN}, l'appareil ne répond pas : Yui l'arrête par précaution.`,
            );
        return this.withDevice(device, async (link) => {
            const prior = readIrrigationActive().runs[o.id];
            if (run && prior?.key === run) {
                if (prior.confirmed) return;
                throw uncertain();
            }
            if (this.stopAsked.get(o.id) !== asked)
                throw new IrrigationError('arrêt demandé entre-temps.');
            if (countdownDps) await link.set(countdownDps, seconds);

            // L'arrêt est prêt, sur disque et en minuterie, avant l'ouverture.
            // Sa fin est fixée à l'ordre : une confirmation tardive ne la
            // repousse pas (la pompe tournerait d'autant plus longtemps).
            const endsAt = this.now() + ms;
            const note = (confirmed: boolean) => {
                updateIrrigationActive((a) => {
                    a.ends[o.id] = endsAt;
                    if (run) a.runs[o.id] = { key: run, confirmed };
                });
                this.arm(o.id, Math.max(0, endsAt - this.now()) + margin);
            };
            note(false);
            const ack = await link.set(dps, true).catch((e) => {
                Logger.warn(`[irrigation] ouverture de ${o.id} : ${reason(e)}`);
                return {} as Record<string, unknown>;
            });
            Logger.info(
                `[irrigation] ${o.id} : réponse à l'ouverture ${JSON.stringify(
                    ack,
                )}`,
            );
            // tuyapi prend n'importe quel message pour une réponse : seule
            // la sortie elle-même dit si elle est ouverte.
            // On relit tant qu'aucun arrêt n'est demandé et, pour la pompe,
            // tant que sa durée n'est pas écoulée : l'arrêt attend derrière.
            const opened =
                ack[dps] === true ||
                (await this.readOpened(
                    link,
                    o,
                    () =>
                        this.stopAsked.get(o.id) === asked &&
                        (timed || this.now() < endsAt),
                ));
            if (opened) return note(true);
            if (this.stopAsked.get(o.id) !== asked)
                throw new IrrigationError('arrêt demandé entre-temps.');

            // Vanne illisible : sa minuterie la ferme, et l'arrêt reste armé
            // à l'heure prévue. La pompe n'a que Yui : arrêt tout de suite.
            if (opened === null && timed) throw uncertain();
            this.arm(o.id, 0);
            if (opened === null) throw uncertain();
            if (run) updateIrrigationActive((a) => delete a.runs[o.id]);
            throw new IrrigationError(
                "l'ordre est passé mais la sortie est restée fermée.",
            );
        });
    }

    /** true = ouverte, false = lue fermée en dernier, null = illisible.
     *  Relit pendant OPEN_CONFIRM_MS au plus, tant que `goOn()`, et écrit
     *  chaque relecture au journal. */
    private async readOpened(
        link: TuyaLink,
        o: IrrigationOutput,
        goOn: () => boolean,
    ): Promise<boolean | null> {
        const until = this.now() + OPEN_CONFIRM_MS;
        let last: boolean | null = null;
        for (let i = 1; i <= OPEN_MAX_READS && goOn(); i++) {
            try {
                if (isOn(await link.get(), o.id)) {
                    Logger.info(`[irrigation] ${o.id} ouverte, relecture ${i}`);
                    return true;
                }
                last = false;
            } catch (e) {
                last = null;
                Logger.info(
                    `[irrigation] ${o.id} relecture ${i} : ${reason(e)}`,
                );
            }
            if (this.now() >= until) break;
            await this.sleep(OPEN_CHECK_MS);
        }
        Logger.info(
            `[irrigation] ${o.id} ${
                last === false ? 'toujours fermée' : 'illisible'
            } à la dernière relecture`,
        );
        return last;
    }

    async stop(target = 'all'): Promise<string> {
        const outputs = resolveOutputs(target, readIrrigationConfig(), 'stop');
        const alone = outputs.length === 1;
        for (const { id } of outputs)
            this.stopAsked.set(id, (this.stopAsked.get(id) ?? 0) + 1);
        try {
            updateIrrigationActive((a) => {
                for (const { id } of outputs) a.stops[id] = this.now();
            });
        } catch (e) {
            Logger.error(`[irrigation] arrêt demandé non noté : ${reason(e)}`);
        }

        const left = (
            await Promise.all(
                DEVICES.map((d) =>
                    this.stopDevice(
                        d,
                        outputs.filter((o) => channelOf(o.id).device === d),
                        alone,
                    ),
                ),
            )
        ).flat();
        const { ends } = readIrrigationActive();
        const noted = left.filter((o) => ends[o.id] !== undefined);
        for (const o of noted) this.arm(o.id, 0);

        const shown = left.filter((o) => o.used || alone);
        if (shown.length)
            throw new Error(
                `${shown
                    .map((o) => o.name)
                    .join(
                        ', ',
                    )} : arrêt non confirmé, l'appareil ne répond pas.${
                    noted.length ? ' Yui réessaie.' : ''
                }`,
            );
        return alone
            ? `${outputs[0].name} : arrêt confirmé.`
            : 'Tout est arrêté.';
    }

    /** Rend les sorties dont l'arrêt n'a pas pu être confirmé. */
    private async stopDevice(
        device: IrrigationDeviceKey,
        outputs: IrrigationOutput[],
        alone: boolean,
    ): Promise<IrrigationOutput[]> {
        const began = this.now();
        let left = outputs.map((o) => o.id);
        for (let i = 0; i < STOP_TRIES && left.length; i++) {
            if (this.now() - began > STOP_ANSWER_MS) break;
            try {
                left = await this.closeOutputs(device, left);
            } catch (e) {
                // Un appareil jamais configuré n'a rien à arrêter.
                if (e instanceof TuyaNotConfiguredError) {
                    if (alone) throw e;
                    return [];
                }
                Logger.warn(`[irrigation] arrêt, ${device} : ${reason(e)}`);
            }
        }
        return outputs.filter((o) => left.includes(o.id));
    }

    async discoverDps(): Promise<Record<string, unknown>> {
        const out: Record<string, unknown> = {};
        for (const d of DEVICES)
            out[d] = await this.withDevice(d, (l) => l.get()).catch(
                (e) => `Erreur : ${reason(e)}`,
            );
        return out;
    }
}

interface ReadResult {
    dps: Record<string, unknown>;
    problem: string | null;
}
