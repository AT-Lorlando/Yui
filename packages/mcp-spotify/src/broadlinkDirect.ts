// Le boîtier infrarouge est interrogé à son adresse. `discover()` de la
// librairie n'émet que vers l'adresse de diffusion du réseau local : depuis
// que les objets connectés ont leur propre réseau, elle ne l'atteint plus.
import * as dgram from 'dgram';
import * as broadlink from 'node-broadlink';

const HELLO_LENGTH = 0x30;
const REPLY_MIN_LENGTH = 0x40;
const LOCKED_OFFSET = 0x7f;

export const BROADLINK_LOCKED_HINT =
    'désactiver « Verrouiller l’appareil » dans l’app BroadLink';

function helloPacket(localPort: number): Buffer {
    const p = Buffer.alloc(HELLO_LENGTH);
    p.writeUInt16LE(localPort, 0x1c);
    p[0x26] = 6;
    p.writeUInt16LE(p.reduce((a, x) => a + x, 0xbeaf) & 0xffff, 0x20);
    return p;
}

export function findBroadlink(
    host: string,
    opts: { port?: number; timeoutMs?: number; attempts?: number } = {},
): Promise<any> {
    const { port = 80, timeoutMs = 1500, attempts = 3 } = opts;

    return new Promise((resolve, reject) => {
        const sock = dgram.createSocket('udp4');
        let timer: NodeJS.Timeout;
        let sent = 0;
        const finish = (fn: () => void) => {
            clearTimeout(timer);
            sock.close();
            fn();
        };
        const send = () => {
            if (sent >= attempts) {
                finish(() =>
                    reject(new Error(`Broadlink : pas de réponse de ${host}`)),
                );
                return;
            }
            sent++;
            sock.send(helloPacket(sock.address().port), port, host);
            timer = setTimeout(send, timeoutMs);
        };

        sock.on('error', (err) => finish(() => reject(err)));
        sock.on('message', (msg, from) => {
            if (from.address !== host || msg.length < REPLY_MIN_LENGTH) return;
            if (msg[LOCKED_OFFSET]) {
                finish(() =>
                    reject(
                        new Error(
                            `Broadlink ${host} verrouillé : ${BROADLINK_LOCKED_HINT}`,
                        ),
                    ),
                );
                return;
            }
            const mac = [...msg.subarray(0x3a, 0x40)].reverse();
            finish(() =>
                resolve(
                    broadlink.genDevice(
                        msg.readUInt16LE(0x34),
                        from as any,
                        mac as any,
                        '',
                        false,
                    ),
                ),
            );
        });
        sock.bind(send);
    });
}
