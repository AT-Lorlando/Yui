import Logger from './logger';

/**
 * Stream an audio URL to a Cast device using DefaultMediaReceiver.
 * This works even when the speaker is not registered as a Spotify Connect device.
 * Returns a close function to stop the Cast session.
 */
export function castStream(
    host: string,
    streamUrl: string,
    contentType = 'audio/mpeg',
): Promise<() => void> {
    const { Client, DefaultMediaReceiver } = require('castv2-client');

    return new Promise((resolve, reject) => {
        const client = new Client();
        const timeout = setTimeout(() => {
            client.close();
            reject(new Error(`Cast stream connect to ${host} timed out`));
        }, 20000);

        client.on('error', (err: Error) => {
            clearTimeout(timeout);
            client.close();
            reject(err);
        });

        client.connect(host, () => {
            Logger.debug(`Cast connected to ${host} for stream`);

            client.launch(
                DefaultMediaReceiver,
                (err: Error | null, player: any) => {
                    if (err) {
                        clearTimeout(timeout);
                        client.close();
                        reject(err);
                        return;
                    }

                    const media = {
                        contentId: streamUrl,
                        contentType,
                        streamType: 'LIVE',
                        metadata: {
                            type: 0,
                            metadataType: 0,
                            title: 'Yui',
                        },
                    };

                    player.load(
                        media,
                        { autoplay: true },
                        (loadErr: Error | null) => {
                            clearTimeout(timeout);
                            if (loadErr) {
                                client.close();
                                reject(loadErr);
                                return;
                            }

                            Logger.info(
                                `Streaming audio to Cast device at ${host}`,
                            );
                            resolve(() => {
                                client.close();
                                Logger.debug(
                                    `Cast stream session to ${host} closed`,
                                );
                            });
                        },
                    );
                },
            );
        });
    });
}
