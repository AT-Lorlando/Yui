// Ouvre Spotify sur une enceinte Google Cast, comme le fait l'app du
// téléphone : même récepteur, même identifiant d'appareil. La lecture lancée
// ensuite par l'API Web est donc, pour l'app, un cast ordinaire (pause,
// volume, transfert vers le téléphone).
import * as crypto from 'crypto';

const SPOTIFY_APP_ID = 'CC32E753';
const SPOTIFY_NAMESPACE = 'urn:x-cast:com.spotify.chromecast.secure.v1';
const DEVICE_TOKEN_URL =
    'https://spclient.wg.spotify.com/device-auth/v1/refresh';
const LOGIN_TIMEOUT_MS = 15000;

interface ReceiverMessage {
    type: string;
    payload?: any;
}

export interface ReceiverChannel {
    send: (message: ReceiverMessage) => void;
    onMessage: (fn: (message: ReceiverMessage) => void) => void;
    onError: (fn: (err: Error) => void) => void;
    close: () => void;
}

interface LoginDeps {
    open: () => Promise<ReceiverChannel>;
    fetch?: (url: string, init: any) => Promise<any>;
    timeoutMs?: number;
}

/** Identifiant Spotify d'une enceinte Cast : dérivé de son nom affiché. */
export function castDeviceId(name: string): string {
    return crypto.createHash('md5').update(name).digest('hex');
}

/**
 * Connecte le compte au récepteur Spotify de l'enceinte et rend l'identifiant
 * sous lequel elle apparaît ensuite dans l'API Web.
 *
 * `accountToken` doit venir du client librespot (`npm run setup:seeder`) :
 * Spotify répond 403 au jeton d'une app développeur. Il n'est envoyé qu'à
 * Spotify ; l'enceinte reçoit un jeton émis pour elle seule.
 */
export async function loginSpotifyReceiver(
    name: string,
    accountToken: string,
    deps: LoginDeps,
): Promise<string> {
    const http = deps.fetch ?? fetch;
    const deviceId = castDeviceId(name);
    const channel = await deps.open();
    let timer: NodeJS.Timeout | undefined;

    try {
        return await new Promise<string>((resolve, reject) => {
            timer = setTimeout(
                () =>
                    reject(new Error(`Spotify ne répond pas sur « ${name} »`)),
                deps.timeoutMs ?? LOGIN_TIMEOUT_MS,
            );
            channel.onError(reject);
            channel.onMessage((message) => {
                if (message.type === 'getInfoResponse') {
                    requestDeviceToken(
                        http,
                        accountToken,
                        message.payload.clientID,
                        deviceId,
                    ).then(
                        (blob) =>
                            channel.send({
                                type: 'addUser',
                                payload: { blob, tokenType: 'accesstoken' },
                            }),
                        reject,
                    );
                } else if (message.type === 'addUserResponse') {
                    resolve(deviceId);
                } else if (/Error$/.test(message.type)) {
                    reject(
                        new Error(
                            `« ${name} » refuse la connexion Spotify : ${
                                message.payload?.statusString ?? message.type
                            }`,
                        ),
                    );
                }
            });
            channel.send({
                type: 'getInfo',
                payload: {
                    remoteName: name,
                    deviceID: deviceId,
                    deviceAPI_isGroup: false,
                },
            });
        });
    } finally {
        clearTimeout(timer);
        channel.close();
    }
}

async function requestDeviceToken(
    http: (url: string, init: any) => Promise<any>,
    accountToken: string,
    clientId: string,
    deviceId: string,
): Promise<string> {
    const res = await http(DEVICE_TOKEN_URL, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${accountToken}`,
            'content-type': 'text/plain;charset=UTF-8',
        },
        body: JSON.stringify({ clientId, deviceId }),
    });
    if (!res.ok) {
        throw new Error(
            `Spotify refuse le jeton d'enceinte (${res.status}) : ${(
                await res.text()
            ).slice(0, 200)}`,
        );
    }
    return (await res.json()).accessToken;
}

/**
 * Lance (ou rejoint) le récepteur Spotify de l'enceinte. Fermer le canal ne
 * l'arrête pas : la lecture continue sans nous.
 */
export function openSpotifyReceiver(host: string): Promise<ReceiverChannel> {
    const { Client, DefaultMediaReceiver } = require('castv2-client');
    class SpotifyReceiver extends DefaultMediaReceiver {
        static APP_ID = SPOTIFY_APP_ID;
    }

    return new Promise((resolve, reject) => {
        const client = new Client();
        let onError: (err: Error) => void = reject;
        const timer = setTimeout(() => {
            client.close();
            reject(new Error(`Cast : pas de réponse de ${host}`));
        }, LOGIN_TIMEOUT_MS);
        // L'écoute reste en place après l'ouverture : une erreur de connexion
        // sans écouteur arrêterait tout le serveur MCP.
        client.on('error', (err: Error) => {
            clearTimeout(timer);
            onError(err);
        });
        client.connect(host, () =>
            client.launch(SpotifyReceiver, (err: Error | null, app: any) => {
                clearTimeout(timer);
                if (err) {
                    client.close();
                    reject(err);
                    return;
                }
                const channel = client.client.createChannel(
                    app.senderId,
                    app.session.transportId,
                    SPOTIFY_NAMESPACE,
                    'JSON',
                );
                resolve({
                    send: (message) => channel.send(message),
                    onMessage: (fn) => channel.on('message', fn),
                    onError: (fn) => (onError = fn),
                    close: () => client.close(),
                });
            }),
        );
    });
}
