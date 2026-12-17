import { matchPlaylistByName, parsePlaylistRef } from './resolvePlaylist';
import { mergePlaylists, readLinkedPlaylists } from './linkedPlaylists';
import dotenv from 'dotenv';
import { resolve } from 'path';
dotenv.config({ path: resolve(__dirname, '../../../.env') });

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
    ListToolsRequestSchema,
    CallToolRequestSchema,
    ErrorCode,
    McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { SpotifyAuth } from './SpotifyAuth';
import { SpotifyController } from './SpotifyController';
import { AmpController } from './AmpController';
import { buildSpotifyTools } from './tools';
import { scanBonjour, type BonjourDevice } from './discovery';
import { castStream } from './cast';
import {
    getStreamUrl,
    startStreamer,
    stopStreamer,
    waitForSeederDevice,
} from './streamer';
import { isSono, mergeSono, resolveSpeakerDevice } from './resolveDevice';
import { findSpeakerTarget } from './speakerTarget';
import { loginSpotifyReceiver, openSpotifyReceiver } from './spotifyCast';
import { playlists as playlistsModule } from './playlists';
import { library as libraryModule } from './library';
import { likesSort as likesSortModule } from './likesSort';
import { getSeederAccessToken, hasSeederToken } from './seederAuth';
import type { ToolHandler, ToolContext } from './types';
import Logger from './logger';

const DEFAULT_SPEAKER =
    process.env.SPOTIFY_DEFAULT_SPEAKER || 'WiiM Ultra-65B6';
const BROADLINK_HOST = process.env.BROADLINK_HOST || '';

let amp: AmpController | null = null;

let spotify: SpotifyController;

let SPOTIFY_TOOL_LIST = buildSpotifyTools();

// Modules portés du mcp-spotify standalone (gestion de playlists, bibliothèque,
// suivis, top/récents) : mêmes définitions + handlers, contexte {api}.
const EXTRA_MODULES = [playlistsModule, libraryModule, likesSortModule];
// Réservés à l'app (gestion de playlists, bibliothèque, tri des likes) : le
// LLM garde ses tools de lecture, pas de quoi réorganiser la bibliothèque.
const EXTRA_TOOLS = EXTRA_MODULES.flatMap((m) =>
    m.tools.map((t) => ({
        ...t,
        inputSchema: { ...t.inputSchema, 'x-audience': ['app'] },
    })),
);
const EXTRA_HANDLERS: Record<string, ToolHandler> = Object.assign(
    {},
    ...EXTRA_MODULES.map((m) => m.handlers),
);

const server = new Server(
    { name: 'mcp-spotify', version: '1.0.0' },
    { capabilities: { tools: {} } },
);

type McpContent = {
    content: Array<{ type: 'text'; text: string }>;
    isError?: true;
};

/**
 * Resolve a speaker name to a Spotify Connect device ID, then call playFn.
 * Only works with devices currently active in Spotify Connect.
 */
/**
 * Les Google Home/Nest ne sont PAS des devices Spotify Connect. Leur chemin
 * est le **streamer local** — librespot
 * s'enregistre comme device Connect (« Yui-Seeder »), son audio est encodé
 * en MP3 et servi en HTTP, et l'enceinte Cast lit ce flux. Spotify se pilote
 * ensuite normalement (le seeder est la cible Connect).
 */
const activeCastSessions = new Map<string, () => void>();

function closeCastSessions(): void {
    for (const [host, close] of activeCastSessions) {
        try {
            close();
        } catch {
            /* déjà fermée */
        }
        activeCastSessions.delete(host);
    }
}

async function findCastDevice(name: string): Promise<BonjourDevice | null> {
    const found = await scanBonjour(4000);
    const lower = name.toLowerCase();
    return (
        found.find((d) => d.name.toLowerCase() === lower) ??
        found.find((d) => d.name.toLowerCase().includes(lower)) ??
        null
    );
}

// Adresse de la Sono, gardée pour éviter une recherche réseau à chaque lecture.
let sonoCast: BonjourDevice | null = null;

async function wakeSono(): Promise<string | null> {
    const token = await getSeederAccessToken();
    if (!token) {
        Logger.warn(
            'Sono en Cast : compte Spotify à autoriser (npm run setup:seeder)',
        );
        return null;
    }
    sonoCast ??=
        (await scanBonjour(4000, (d) => isSono(d.name))).find((d) =>
            isSono(d.name),
        ) ?? null;
    if (!sonoCast) {
        Logger.warn('Sono introuvable en Cast sur le réseau');
        return null;
    }
    const { name, host } = sonoCast;
    try {
        return await loginSpotifyReceiver(name, token, {
            open: () => openSpotifyReceiver(host),
        });
    } catch (err) {
        sonoCast = null;
        throw err;
    }
}

const findTarget = (name: string) =>
    findSpeakerTarget(name, DEFAULT_SPEAKER, {
        getDevices: () => spotify.getDevices(),
        findCastDevice,
        wakeSono,
    });

async function playViaCast(
    cast: BonjourDevice,
    playFn: (deviceId?: string) => Promise<string>,
): Promise<McpContent> {
    Logger.info(
        `Lecture via cast : streamer librespot → ${cast.name} (${cast.host})`,
    );
    // Redémarrer le streamer avec un token frais (celui d'un vieux run peut
    // avoir expiré — librespot ne le rafraîchit pas). Token du seeder
    // (OAuth librespot, `npm run setup:seeder`) en priorité : le token de
    // notre app est refusé par Spotify Connect.
    stopStreamer();
    closeCastSessions();
    const seederToken = await getSeederAccessToken().catch((e) => {
        Logger.warn(`Seeder : refresh du token impossible — ${e}`);
        return null;
    });
    if (!seederToken && !hasSeederToken()) {
        throw new Error(
            `« ${cast.name} » est une enceinte Cast : il faut autoriser le streamer une fois (npm run setup:seeder) — Spotify refuse l’enregistrement Connect au token de l’app.`,
        );
    }
    startStreamer(seederToken ?? spotify.getAccessToken());
    const seederId = await waitForSeederDevice(() => spotify.getDevices());
    if (!seederId) {
        stopStreamer();
        throw new Error(
            'librespot (Yui-Seeder) ne s’est pas enregistré dans Spotify Connect',
        );
    }
    const close = await castStream(cast.host, getStreamUrl());
    activeCastSessions.set(cast.host, close);
    await spotify.transferPlayback(seederId);
    await new Promise((r) => setTimeout(r, 1200));
    const description = await playFn(seederId);
    return {
        content: [
            {
                type: 'text',
                text: `${description} (diffusé sur ${cast.name})`,
            },
        ],
    };
}

async function playOnSpeaker(
    speakerName: string | undefined,
    playFn: (deviceId?: string) => Promise<string>,
): Promise<McpContent> {
    if (amp) {
        await amp
            .ensureOn()
            .catch((err) =>
                Logger.warn(
                    `Amp power-on failed: ${
                        err instanceof Error ? err.message : err
                    }`,
                ),
            );
    }

    if (!speakerName) {
        const description = await playFn(undefined);
        return { content: [{ type: 'text', text: description }] };
    }

    const target = await findTarget(speakerName);
    if (target.kind === 'cast') return playViaCast(target.cast, playFn);
    if (target.kind === 'missing') {
        const names =
            target.devices
                .map((d) => `${d.name} (${d.type})`)
                .filter(Boolean)
                .join(', ') || 'aucun';
        const hint = isSono(speakerName)
            ? " Réveille l'enceinte, ou choisis-la une fois dans l'app Spotify."
            : '';
        return {
            content: [
                {
                    type: 'text',
                    text: `« ${speakerName} » n'est pas visible dans Spotify Connect. Appareils visibles : ${names}.${hint}`,
                },
            ],
            isError: true,
        };
    }
    const deviceId = target.device.id!;

    await spotify.transferPlayback(deviceId);
    // Le transfert n'est pas synchrone côté Spotify : un play immédiat peut
    // tomber sur 404 "Device not found". Une reprise suffit en pratique.
    let description: string;
    try {
        description = await playFn(deviceId);
    } catch (err: any) {
        if (
            err?.statusCode === 404 ||
            /NO_ACTIVE_DEVICE|not found/i.test(String(err?.message))
        ) {
            Logger.warn(
                'play après transfert a échoué (404) — nouvelle tentative dans 1.5s',
            );
            await new Promise((r) => setTimeout(r, 1500));
            description = await playFn(deviceId);
        } else {
            throw err;
        }
    }
    return { content: [{ type: 'text', text: description }] };
}

server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: [...SPOTIFY_TOOL_LIST, ...EXTRA_TOOLS] };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    try {
        switch (name) {
            case 'list_speakers': {
                const devices = mergeSono(await spotify.getDevices());
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify(devices, null, 2),
                        },
                    ],
                };
            }

            case 'play_music': {
                const query = (args as any)?.query as string | undefined;
                const uri = (args as any)?.uri as string | undefined;
                const speakerName = (args as any)?.speakerName as
                    | string
                    | undefined;

                return await playOnSpeaker(
                    speakerName || DEFAULT_SPEAKER,
                    async (deviceId) => {
                        if (uri) {
                            await spotify.playUri(uri, deviceId);
                            return `Playing ${uri}.`;
                        }
                        if (query) {
                            const results = await spotify.search(
                                query,
                                'track',
                            );
                            if (results.length === 0)
                                throw new Error(
                                    `No tracks found for "${query}".`,
                                );
                            const track = results[0];
                            await spotify.playUri(track.uri, deviceId);
                            return `Playing "${track.name}" by ${track.artist}.`;
                        }
                        await spotify.play(deviceId);
                        return `Playback resumed.`;
                    },
                );
            }

            case 'play_liked_tracks': {
                const speakerName = (args as any)?.speakerName as
                    | string
                    | undefined;
                const limit = Math.min(
                    100,
                    Math.max(1, Number((args as any)?.limit ?? 50)),
                );
                return await playOnSpeaker(
                    speakerName || DEFAULT_SPEAKER,
                    async (deviceId) => {
                        let uris: string[];
                        try {
                            uris = await spotify.getSavedTrackUris(100);
                        } catch (err: any) {
                            if (err?.statusCode === 403) {
                                throw new Error(
                                    "Le token Spotify n'a pas le scope user-library-read — " +
                                        'relancer `npm run setup:spotify` pour ré-autoriser.',
                                );
                            }
                            throw err;
                        }
                        if (!uris.length)
                            throw new Error('Aucun titre liké trouvé.');
                        // Mélange (Fisher-Yates) — l'API joue les uris dans l'ordre donné.
                        for (let i = uris.length - 1; i > 0; i--) {
                            const j = Math.floor(Math.random() * (i + 1));
                            [uris[i], uris[j]] = [uris[j], uris[i]];
                        }
                        await spotify.playUris(uris.slice(0, limit), deviceId);
                        return `Lecture aléatoire de ${Math.min(
                            uris.length,
                            limit,
                        )} titres likés.`;
                    },
                );
            }

            case 'play_album': {
                const query = String((args as any).query);

                return await playOnSpeaker(
                    ((args as any).speakerName as string | undefined) ??
                        DEFAULT_SPEAKER,
                    async (deviceId) => {
                        const results = await spotify.search(query, 'album');
                        if (results.length === 0)
                            throw new Error(`No albums found for "${query}".`);
                        const album = results[0];
                        await spotify.playUri(album.uri, deviceId);
                        return `Playing album "${album.name}" by ${album.artist}.`;
                    },
                );
            }

            case 'play_playlist': {
                const query = String((args as any).query);
                const shuffle = (args as any).shuffle === true;
                const speaker =
                    ((args as any).speakerName as string | undefined) ??
                    DEFAULT_SPEAKER;

                const play = async (
                    uri: string,
                    deviceId: string | undefined,
                    total?: number,
                ) => {
                    if (!shuffle) {
                        await spotify.playUri(uri, deviceId);
                        return;
                    }
                    const count =
                        total ?? (await spotify.getPlaylistTrackCount(uri));
                    await spotify.playUriShuffled(uri, deviceId, count);
                };

                return await playOnSpeaker(speaker, async (deviceId) => {
                    const suffix = shuffle ? ' (aléatoire)' : '';
                    // Lien / URI / id collé (app) : lecture directe — c'est le
                    // seul chemin pour une playlist générée par Spotify
                    // (« Radio Montée »), absente de /me/playlists et de la
                    // recherche catalogue.
                    const ref = parsePlaylistRef(query);
                    if (ref.kind === 'id') {
                        const info = await spotify.getPlaylistInfo(ref.id);
                        const label =
                            info?.name ??
                            (typeof (args as any).label === 'string'
                                ? (args as any).label
                                : 'Spotify');
                        await play(
                            `spotify:playlist:${ref.id}`,
                            deviceId,
                            info?.tracks || undefined,
                        );
                        return `Playing playlist "${label}"${suffix}.`;
                    }
                    // « Mes playlists » (favoris + liens collés) d'abord :
                    // c'est là que vivent les playlists hors API.
                    const linked = matchPlaylistByName(
                        readLinkedPlaylists(),
                        query,
                    );
                    if (linked.ok) {
                        const fav = linked.playlist;
                        await play(fav.uri, deviceId, fav.tracks || undefined);
                        return `Playing your playlist "${fav.name}"${suffix}.`;
                    }
                    // Nom exact d'abord, puis partiel unique (une playlist
                    // « Radio Montée » ne doit pas céder à « Radio … »).
                    const myPlaylists = await spotify.getUserPlaylists();
                    const matched = matchPlaylistByName(myPlaylists, query);
                    if (matched.ok) {
                        const match = matched.playlist;
                        await play(match.uri, deviceId, match.tracks);
                        return `Playing your playlist "${match.name}"${suffix}.`;
                    }

                    const results = await spotify.search(query, 'playlist');
                    if (results.length === 0)
                        throw new Error(`No playlists found for "${query}".`);
                    const playlist = results[0];
                    await play(playlist.uri, deviceId);
                    return `Playing playlist "${playlist.name}" by ${playlist.owner}${suffix}.`;
                });
            }

            case 'play_artist_radio': {
                const artist = String((args as any).artist);

                return await playOnSpeaker(
                    ((args as any).speakerName as string | undefined) ??
                        DEFAULT_SPEAKER,
                    async (deviceId) => {
                        const radio = await spotify.getArtistRadio(artist);
                        if (radio.uri) {
                            await spotify.playUri(radio.uri, deviceId);
                        } else {
                            await spotify.playUris(radio.uris!, deviceId);
                        }
                        return `Playing ${radio.label} for "${radio.artistName}".`;
                    },
                );
            }

            case 'pause_music': {
                await spotify.pause();
                return {
                    content: [{ type: 'text', text: 'Playback paused.' }],
                };
            }

            case 'stop_music': {
                await spotify.pause();
                closeCastSessions();
                stopStreamer();
                if (amp) {
                    await amp
                        .turnOff()
                        .catch((err) =>
                            Logger.warn(
                                `Amp power-off failed: ${
                                    err instanceof Error ? err.message : err
                                }`,
                            ),
                        );
                }
                return {
                    content: [
                        {
                            type: 'text',
                            text: 'Music stopped and amplifier turned off.',
                        },
                    ],
                };
            }

            case 'next_track': {
                await spotify.nextTrack();
                return {
                    content: [{ type: 'text', text: 'Skipped to next track.' }],
                };
            }

            case 'previous_track': {
                await spotify.previousTrack();
                return {
                    content: [
                        { type: 'text', text: 'Skipped to previous track.' },
                    ],
                };
            }

            case 'set_volume': {
                const percent = Number((args as any).percent);
                await spotify.setVolume(percent);
                return {
                    content: [
                        { type: 'text', text: `Volume set to ${percent}%.` },
                    ],
                };
            }

            case 'set_shuffle': {
                const enabled = Boolean((args as any).enabled);
                await spotify.setShuffle(enabled);
                return {
                    content: [
                        {
                            type: 'text',
                            text: `Shuffle ${
                                enabled ? 'enabled' : 'disabled'
                            }.`,
                        },
                    ],
                };
            }

            case 'set_repeat': {
                const mode = (args as any).mode as 'off' | 'track' | 'context';
                await spotify.setRepeat(mode);
                const labels = {
                    off: 'off',
                    track: 'repeat current track',
                    context: 'repeat album/playlist',
                };
                return {
                    content: [
                        {
                            type: 'text',
                            text: `Repeat set to: ${labels[mode]}.`,
                        },
                    ],
                };
            }

            case 'add_to_queue': {
                const query = (args as any)?.query as string | undefined;
                const uri = (args as any)?.uri as string | undefined;

                if (uri) {
                    await spotify.addToQueue(uri);
                    return {
                        content: [
                            { type: 'text', text: `Added to queue: ${uri}.` },
                        ],
                    };
                }
                if (query) {
                    const results = await spotify.search(query, 'track');
                    if (results.length === 0)
                        throw new Error(`No tracks found for "${query}".`);
                    const track = results[0];
                    await spotify.addToQueue(track.uri);
                    return {
                        content: [
                            {
                                type: 'text',
                                text: `Added to queue: "${track.name}" by ${track.artist}.`,
                            },
                        ],
                    };
                }
                throw new Error('Provide either query or uri.');
            }

            case 'get_playback_state': {
                const state = await spotify.getPlaybackState();
                return {
                    content: [
                        { type: 'text', text: JSON.stringify(state, null, 2) },
                    ],
                };
            }

            case 'search_music': {
                const query = String((args as any).query);
                const type =
                    ((args as any).type as
                        | 'track'
                        | 'album'
                        | 'playlist'
                        | 'artist') || 'track';
                const results = await spotify.search(query, type);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify(results, null, 2),
                        },
                    ],
                };
            }

            case 'playlist_info': {
                const ref = parsePlaylistRef(String((args as any).ref ?? ''));
                if (ref.kind !== 'id')
                    throw new Error(
                        'ref must be a Spotify playlist link, URI or id',
                    );
                const info = await spotify.getPlaylistInfo(ref.id);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify(
                                info ?? {
                                    id: ref.id,
                                    uri: `spotify:playlist:${ref.id}`,
                                    unavailable: true,
                                },
                            ),
                        },
                    ],
                };
            }

            case 'get_my_playlists': {
                // Favoris (registre) en tête avec `pinned: true`, puis le compte.
                const playlists = mergePlaylists(
                    readLinkedPlaylists(),
                    await spotify.getUserPlaylists(),
                );
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify(playlists, null, 2),
                        },
                    ],
                };
            }

            case 'refresh_speakers': {
                const devices = await spotify.getDevices();
                return {
                    content: [
                        {
                            type: 'text',
                            text: `${
                                devices.length
                            } active Spotify Connect device(s): ${
                                devices.map((d) => d.name).join(', ') || 'none'
                            }.`,
                        },
                    ],
                };
            }

            case 'amp_off': {
                if (!amp)
                    return {
                        content: [
                            {
                                type: 'text',
                                text: 'Amp not configured (BROADLINK_HOST missing).',
                            },
                        ],
                    };
                await amp.turnOff();
                return {
                    content: [{ type: 'text', text: 'Ampli Marantz éteint.' }],
                };
            }

            case 'amp_on': {
                if (!amp)
                    return {
                        content: [
                            {
                                type: 'text',
                                text: 'Amp not configured (BROADLINK_HOST missing).',
                            },
                        ],
                    };
                await amp.ensureOn();
                return {
                    content: [{ type: 'text', text: 'Ampli Marantz allumé.' }],
                };
            }

            case 'amp_set_state': {
                if (!amp)
                    return {
                        isError: true,
                        content: [
                            {
                                type: 'text',
                                text: 'Amp not configured (BROADLINK_HOST missing).',
                            },
                        ],
                    };
                const wanted = (args as any)?.state;
                if (wanted !== 'on' && wanted !== 'off')
                    return {
                        isError: true,
                        content: [
                            {
                                type: 'text',
                                text: "state doit valoir 'on' ou 'off'.",
                            },
                        ],
                    };
                const state = await amp.forceState(wanted);
                return {
                    content: [
                        {
                            type: 'text',
                            text: `État de l'ampli noté : ${
                                state === 'on' ? 'allumé' : 'éteint'
                            }`,
                        },
                    ],
                };
            }

            case 'transfer_playback_to_speakers': {
                const target =
                    ((args as any)?.speaker as string | undefined) ??
                    DEFAULT_SPEAKER;
                if (amp) {
                    await amp
                        .ensureOn()
                        .catch((e) => Logger.warn(`Amp power-on failed: ${e}`));
                }
                let device;
                if (isSono(target)) {
                    const found = await findTarget(target);
                    if (found.kind === 'connect') device = found.device;
                } else {
                    device = resolveSpeakerDevice(
                        await spotify.getDevices(),
                        target,
                        { avrFallback: target === DEFAULT_SPEAKER },
                    );
                }
                if (!device?.id) {
                    return {
                        content: [
                            {
                                type: 'text',
                                text: `Aucune cible "${target}" trouvée ou aucune lecture active.`,
                            },
                        ],
                    };
                }
                await spotify.transferPlayback(device.id);
                return {
                    content: [
                        {
                            type: 'text',
                            text: `Lecture transférée vers ${device.name}.`,
                        },
                    ],
                };
            }

            default: {
                const extra = EXTRA_HANDLERS[name];
                if (!extra) {
                    throw new McpError(
                        ErrorCode.MethodNotFound,
                        `Unknown tool: ${name}`,
                    );
                }
                const ctx: ToolContext = {
                    api: spotify.rawApi(),
                    defaultSpeaker: DEFAULT_SPEAKER,
                };
                return await extra(
                    (args ?? {}) as Record<string, unknown>,
                    ctx,
                );
            }
        }
    } catch (error) {
        if (error instanceof McpError) throw error;
        Logger.error(
            `Tool ${name} raw error: ${JSON.stringify(
                error,
                Object.getOwnPropertyNames(error),
            )}`,
        );
        const message =
            error instanceof Error
                ? error.message
                : (error as any)?.error?.message ??
                  (error as any)?.message ??
                  JSON.stringify(error);
        Logger.error(`Tool ${name} failed: ${message}`);
        return {
            content: [{ type: 'text', text: `Error: ${message}` }],
            isError: true,
        };
    }
});

async function main() {
    if (BROADLINK_HOST) {
        amp = new AmpController(BROADLINK_HOST);
        amp.connect().catch((err) =>
            Logger.warn(
                `Broadlink connect failed: ${
                    err instanceof Error ? err.message : err
                }`,
            ),
        );
    }

    Logger.info('Authenticating with Spotify...');
    const api = await SpotifyAuth.connect();
    spotify = new SpotifyController(api);
    Logger.info('Spotify authenticated.');

    // Populate speaker + playlist enums best-effort after auth. The playlist
    // list is refreshed periodically so a new playlist shows up in the scene
    // editor without a restart.
    const refreshToolEnums = async () => {
        try {
            const [devs, playlists, castDevs] = await Promise.all([
                spotify.getDevices().catch(() => []),
                spotify.getUserPlaylists().catch(() => []),
                scanBonjour(5000).catch(() => []),
            ]);
            const speakerNames = [
                ...devs.map((d: any) => d.name),
                // Enceintes Cast (Google Home…) réveillables à la demande.
                ...castDevs.map((d) => d.name),
            ].filter(
                (n: any): n is string => !!n && !/^[0-9a-f]{16,}$/.test(n),
            );
            const names = mergePlaylists(readLinkedPlaylists(), playlists)
                .map((p: any) => p.name)
                .filter((n: any): n is string => !!n);
            SPOTIFY_TOOL_LIST = buildSpotifyTools(
                [...new Set(speakerNames)],
                [...new Set(names)],
            );
        } catch {
            /* keep previous enums */
        }
    };
    await refreshToolEnums();
    setInterval(() => void refreshToolEnums(), 10 * 60 * 1000).unref?.();

    // Spotify access tokens expire after 1 hour. Refresh every 50 minutes so the
    // token is always valid regardless of how long the process runs.
    const REFRESH_INTERVAL_MS = 50 * 60 * 1000;
    setInterval(() => {
        spotify
            .refreshToken()
            .catch((err) =>
                Logger.warn(`Spotify token refresh failed: ${err}`),
            );
    }, REFRESH_INTERVAL_MS);
    Logger.info(
        `Spotify token auto-refresh scheduled every ${
            REFRESH_INTERVAL_MS / 60_000
        } minutes`,
    );

    const transport = new StdioServerTransport();
    await server.connect(transport);
    Logger.info('mcp-spotify server running on stdio');
}

main().catch((err) => {
    Logger.error('fatal error', err);
    process.exit(1);
});
