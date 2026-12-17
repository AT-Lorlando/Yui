import * as fs from 'fs';
import Logger from './logger';
import { dataPath } from '@yui/shared';
import { AMP_SETTLE_MS, settleDelay } from './ampSettle';
import { findBroadlink } from './broadlinkDirect';

const CODES_FILE = dataPath('broadlink-codes.json');
const STATE_FILE = dataPath('amp-state.json');

type AmpCodes = Record<string, string>;

function readState(): 'on' | 'off' {
    try {
        const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
        return s.marantz_amp === 'on' ? 'on' : 'off';
    } catch {
        return 'off';
    }
}

function writeState(state: 'on' | 'off'): void {
    fs.writeFileSync(STATE_FILE, JSON.stringify({ marantz_amp: state }));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Au-delà, le boîtier est considéré muet (il répond en ~100 ms). */
const REPLY_TIMEOUT_MS = 4000;

class NoReplyError extends Error {}

/** La librairie attend la réponse sans limite : un paquet perdu bloquerait
 *  toute la file de commandes. */
function withTimeout<T>(p: Promise<T>, ms: number, host: string): Promise<T> {
    let timer: NodeJS.Timeout;
    const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(
            () =>
                reject(
                    new NoReplyError(`Broadlink : pas de réponse de ${host}`),
                ),
            ms,
        );
    });
    return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}

export class AmpController {
    private host: string;
    private device: any = null;
    private codes: AmpCodes;
    private connecting: Promise<void> | null = null;
    // Les ordres de puissance sont SÉRIALISÉS et espacés d'AMP_SETTLE_MS :
    // deux toggles rapprochés (ON puis OFF depuis l'app) partaient en
    // parallèle, le second était ignoré par l'ampli encore en train de
    // s'allumer, et l'état persisté disait « off » devant un ampli allumé.
    private queue: Promise<unknown> = Promise.resolve();
    private lastToggleAt = 0;

    private readonly find: (host: string) => Promise<any>;
    private readonly replyTimeoutMs: number;

    constructor(
        host: string,
        opts: {
            find?: (host: string) => Promise<any>;
            replyTimeoutMs?: number;
        } = {},
    ) {
        this.host = host;
        this.find = opts.find ?? ((h) => findBroadlink(h));
        this.replyTimeoutMs = opts.replyTimeoutMs ?? REPLY_TIMEOUT_MS;
        const raw = JSON.parse(fs.readFileSync(CODES_FILE, 'utf-8'));
        this.codes = raw.marantz_amp as AmpCodes;
    }

    async connect(): Promise<void> {
        if (this.device) return;
        if (this.connecting) return this.connecting;

        this.connecting = (async () => {
            const found = await this.find(this.host);
            try {
                await withTimeout(found.auth(), this.replyTimeoutMs, this.host);
            } catch (err) {
                found.socket?.close();
                throw err;
            }
            this.device = found;
            Logger.info(`Broadlink connected to ${this.host}`);
        })().finally(() => {
            this.connecting = null;
        });

        return this.connecting;
    }

    private async sendCode(command: string): Promise<void> {
        const code = this.codes[command];
        if (!code) throw new Error(`Unknown amp command: ${command}`);
        await this.connect();
        try {
            await this.sendOnce(code);
        } catch (err) {
            // Muet : l'infrarouge est peut-être parti, renvoyer une bascule
            // annulerait la première. Refusé : rien n'est parti (session
            // périmée, boîtier redémarré), on renvoie une fois.
            if (err instanceof NoReplyError) throw err;
            Logger.warn(`Broadlink refused the command, reconnecting: ${err}`);
            await this.connect();
            await this.sendOnce(code);
        }
    }

    private async sendOnce(code: string): Promise<void> {
        const device = this.device;
        try {
            await withTimeout(
                device.sendData(code),
                this.replyTimeoutMs,
                this.host,
            );
        } catch (err) {
            this.device = null;
            device.socket?.close();
            throw err;
        }
    }

    private run<T>(fn: () => Promise<T>): Promise<T> {
        const next = this.queue.then(fn, fn);
        this.queue = next.catch(() => undefined);
        return next;
    }

    private async setPower(target: 'on' | 'off'): Promise<void> {
        if (readState() === target) {
            Logger.info(`Amp already ${target} — skipping power toggle`);
            return;
        }
        const wait = settleDelay(this.lastToggleAt, Date.now(), AMP_SETTLE_MS);
        if (wait > 0) {
            Logger.info(
                `Amp settling — waiting ${wait} ms before power toggle`,
            );
            await sleep(wait);
        }
        Logger.info(
            `Amp ${
                target === 'on' ? 'off' : 'on'
            } — sending power_toggle to turn ${target}`,
        );
        await this.sendCode('power_toggle');
        this.lastToggleAt = Date.now();
        writeState(target);
    }

    ensureOn(): Promise<void> {
        return this.run(() => this.setPower('on'));
    }

    turnOff(): Promise<void> {
        return this.run(() => this.setPower('off'));
    }

    /**
     * Corrige l'état mémorisé SANS envoyer d'IR (coupure de courant : l'ampli
     * est revenu éteint alors que le fichier dit « on »). Passe par la même
     * file que les toggles pour ne jamais s'intercaler avec l'un d'eux.
     */
    forceState(state: 'on' | 'off'): Promise<'on' | 'off'> {
        return this.run(async () => {
            writeState(state);
            Logger.info(`Amp state forced to ${state} (no IR sent)`);
            return state;
        });
    }
}
