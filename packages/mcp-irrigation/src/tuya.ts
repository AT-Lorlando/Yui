// Accès local aux deux appareils Tuya : la pompe (directe) et la minuterie
// radio à trois vannes, jointe à travers sa passerelle (`cid` = la minuterie).
// @ts-ignore — tuyapi ships JS with JSDoc types, not full TS declarations
import TuyAPI from 'tuyapi';
import type { Socket } from 'net';
import type { IrrigationDeviceKey } from '@yui/shared';
import Logger from './logger';

export interface TuyaLink {
    get(): Promise<Record<string, unknown>>;
    /** Rend les points Tuya annoncés en réponse, s'il y en a. */
    set(dps: number, value: boolean | number): Promise<Record<string, unknown>>;
    close(): void;
}
export type OpenTuya = (device: IrrigationDeviceKey) => Promise<TuyaLink>;

export interface TuyaSettings {
    id: string;
    key: string;
    ip: string;
    version: string;
    cid?: string;
}

export class TuyaNotConfiguredError extends Error {}

const CONNECT_MS = 8000;

export function tuyaSettings(
    device: IrrigationDeviceKey,
    env: Record<string, string | undefined> = process.env,
): TuyaSettings {
    const gateway = device === 'vannes';
    const keys = gateway
        ? [
              'TUYA_GATEWAY_IP',
              'TUYA_GATEWAY_ID',
              'TUYA_GATEWAY_CID',
              'TUYA_GATEWAY_KEY',
          ]
        : ['TUYA_DEVICE_IP', 'TUYA_DEVICE_ID', 'TUYA_LOCAL_KEY'];
    const missing = keys.filter((k) => !env[k]);
    if (missing.length)
        throw new TuyaNotConfiguredError(
            `${gateway ? 'Vannes' : 'Pompe'} non configurée${
                gateway ? 's' : ''
            }, réglages manquants : ${missing.join(', ')}.`,
        );
    if (gateway)
        return {
            id: env.TUYA_GATEWAY_ID as string,
            key: env.TUYA_GATEWAY_KEY as string,
            ip: env.TUYA_GATEWAY_IP as string,
            version: env.TUYA_GATEWAY_VERSION || '3.5',
            cid: env.TUYA_GATEWAY_CID as string,
        };
    return {
        id: env.TUYA_DEVICE_ID as string,
        key: env.TUYA_LOCAL_KEY as string,
        ip: env.TUYA_DEVICE_IP as string,
        version: env.TUYA_VERSION || '3.3',
    };
}

export const openTuya: OpenTuya = async (device) =>
    connectTuya(tuyaSettings(device));

export async function connectTuya(
    { cid, ...settings }: TuyaSettings,
    connectMs = CONNECT_MS,
): Promise<TuyaLink> {
    const client = new TuyAPI({
        ...settings,
        issueGetOnConnect: false,
        issueRefreshOnConnect: false,
    });
    // Sans écouteur, une erreur du socket arrêterait tout le serveur MCP.
    client.on('error', (e: unknown) =>
        Logger.warn(
            `[irrigation] ${settings.ip} : ${
                e instanceof Error ? e.message : e
            }`,
        ),
    );
    const close = () => {
        // tuyapi relance seul une connexion perdue, et disconnect() n'agit pas
        // avant la fin de la poignée de main : sans ces deux lignes, un ordre
        // pourrait partir plus tard, ou le socket rester ouvert.
        client.connect = () => Promise.reject(new Error('connexion fermée'));
        client.disconnect();
        // champ interne de tuyapi, absent de ses types
        (client as unknown as { client?: Socket }).client?.destroy();
    };
    let timer: NodeJS.Timeout | undefined;
    try {
        await Promise.race([
            client.connect(),
            new Promise((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error('connexion trop longue')),
                    connectMs,
                );
            }),
        ]);
    } catch (e) {
        close();
        throw e;
    } finally {
        clearTimeout(timer);
    }
    const sub = cid ? { cid } : {};
    return {
        get: async () => {
            const data = await client.get({ schema: true, ...sub });
            if (!data || typeof data !== 'object' || !data.dps)
                throw new Error('réponse illisible');
            return data.dps;
        },
        set: async (dps, value) => {
            const data = await client.set({ dps, set: value, ...sub });
            return data?.dps ?? {};
        },
        close,
    };
}
