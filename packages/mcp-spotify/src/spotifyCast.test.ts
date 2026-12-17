import assert from 'assert';
import { castDeviceId, loginSpotifyReceiver } from './spotifyCast';

const SONO_ID = '9897111905b753701912f9482db1e09b';

type Msg = { type: string; payload?: any };

// Récepteur Spotify simulé : répond à `getInfo` et `addUser` comme le vrai.
function receiver(reply: (m: Msg) => Msg | null) {
    const sent: Msg[] = [];
    const state = { closed: 0 };
    let onMessage: (m: Msg) => void = () => undefined;
    let onError: (e: Error) => void = () => undefined;
    return {
        sent,
        state,
        fail: (e: Error) => onError(e),
        open: async () => ({
            send: (m: Msg) => {
                sent.push(m);
                const r = reply(m);
                if (r) setImmediate(() => onMessage(r));
            },
            onMessage: (fn: (m: Msg) => void) => (onMessage = fn),
            onError: (fn: (e: Error) => void) => (onError = fn),
            close: () => void state.closed++,
        }),
    };
}
const normal = (m: Msg): Msg | null =>
    m.type === 'getInfo'
        ? {
              type: 'getInfoResponse',
              payload: { clientID: 'client-cast', deviceID: SONO_ID },
          }
        : { type: 'addUserResponse', payload: { status: 101 } };

const calls: { url: string; init: any }[] = [];
const http =
    (status: number, body: unknown) =>
    async (url: string, init: any): Promise<any> => {
        calls.push({ url, init });
        return {
            ok: status === 200,
            status,
            json: async () => body,
            text: async () => String(body),
        };
    };

async function run() {
    // L'identifiant est celui que l'app Spotify donne à la même enceinte :
    // relevé sur la vraie Sono.
    assert.strictEqual(castDeviceId('Sono'), SONO_ID);

    const r = receiver(normal);
    const id = await loginSpotifyReceiver('Sono', 'jeton-compte', {
        open: r.open,
        fetch: http(200, { accessToken: 'jeton-appareil' }),
    });
    assert.strictEqual(id, SONO_ID);
    assert.deepStrictEqual(r.sent, [
        {
            type: 'getInfo',
            payload: {
                remoteName: 'Sono',
                deviceID: SONO_ID,
                deviceAPI_isGroup: false,
            },
        },
        {
            type: 'addUser',
            payload: { blob: 'jeton-appareil', tokenType: 'accesstoken' },
        },
    ]);
    // Le jeton du compte ne va qu'à Spotify, jamais à l'enceinte.
    assert.strictEqual(
        calls[0].url,
        'https://spclient.wg.spotify.com/device-auth/v1/refresh',
    );
    assert.strictEqual(
        calls[0].init.headers.authorization,
        'Bearer jeton-compte',
    );
    assert.deepStrictEqual(JSON.parse(calls[0].init.body), {
        clientId: 'client-cast',
        deviceId: SONO_ID,
    });
    assert.strictEqual(r.state.closed, 1, 'connexion refermée');

    // Jeton refusé (c'est ce que renvoie Spotify au jeton de l'app Yui).
    const denied = receiver(normal);
    await assert.rejects(
        loginSpotifyReceiver('Sono', 't', {
            open: denied.open,
            fetch: http(403, 'RBAC: access denied'),
        }),
        /403/,
    );
    assert.strictEqual(denied.state.closed, 1);
    assert.strictEqual(denied.sent.length, 1, 'pas de addUser sans jeton');

    // Refus du récepteur.
    const refused = receiver((m) =>
        m.type === 'getInfo'
            ? normal(m)
            : { type: 'addUserError', payload: { statusString: 'ERROR-BAD' } },
    );
    await assert.rejects(
        loginSpotifyReceiver('Sono', 't', {
            open: refused.open,
            fetch: http(200, { accessToken: 'x' }),
        }),
        /ERROR-BAD/,
    );
    assert.strictEqual(refused.state.closed, 1);

    // Enceinte muette : on n'attend pas sans fin.
    const mute = receiver(() => null);
    await assert.rejects(
        loginSpotifyReceiver('Sono', 't', {
            open: mute.open,
            fetch: http(200, {}),
            timeoutMs: 40,
        }),
        /Sono/,
    );
    assert.strictEqual(mute.state.closed, 1);

    // Connexion coupée en route.
    const cut = receiver(() => null);
    const pending = loginSpotifyReceiver('Sono', 't', {
        open: cut.open,
        fetch: http(200, {}),
        timeoutMs: 5000,
    });
    setTimeout(() => cut.fail(new Error('ECONNRESET')), 10);
    await assert.rejects(pending, /ECONNRESET/);
    assert.strictEqual(cut.state.closed, 1);

    console.log('All spotifyCast tests passed');
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});
