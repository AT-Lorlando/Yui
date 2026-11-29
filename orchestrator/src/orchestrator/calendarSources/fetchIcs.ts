// Lecture HTTP d'un flux ICS. L'URL est un SECRET : aucun message d'erreur
// n'en contient la moindre partie (ni hôte, ni chemin, ni requête) — les
// erreurs de fetch natives la citent parfois, elles ne sont jamais relayées.

export type IcsFetch =
    | {
          status: 'ok';
          text: string;
          etag: string | null;
          lastModified: string | null;
      }
    | { status: 'not-modified' };

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;

function isTimeout(e: unknown): boolean {
    const name = (e as { name?: unknown } | null)?.name;
    return name === 'TimeoutError' || name === 'AbortError';
}

/** Code d'erreur réseau seul (ENOTFOUND, ECONNREFUSED…), jamais son message. */
function networkCode(e: unknown): string {
    const code = (e as { cause?: { code?: unknown } } | null)?.cause?.code;
    return typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code)
        ? code
        : 'erreur';
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
    if (!res.body) return '';
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error('Flux ICS trop volumineux');
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

export async function fetchIcs(
    url: string,
    cond: { etag?: string | null; lastModified?: string | null },
    deps: {
        fetch?: typeof fetch;
        timeoutMs?: number;
        maxBytes?: number;
    } = {},
): Promise<IcsFetch> {
    const doFetch = deps.fetch ?? fetch;
    const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBytes = deps.maxBytes ?? DEFAULT_MAX_BYTES;
    const timeoutLabel = `délai dépassé (${Math.round(timeoutMs / 1000)} s)`;

    const headers: Record<string, string> = {
        Accept: 'text/calendar, text/plain;q=0.9, */*;q=0.1',
    };
    if (cond.etag) headers['If-None-Match'] = cond.etag;
    if (cond.lastModified) headers['If-Modified-Since'] = cond.lastModified;

    let res: Response;
    try {
        res = await doFetch(url, {
            method: 'GET',
            headers,
            redirect: 'follow',
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (e) {
        if (isTimeout(e)) throw new Error(timeoutLabel);
        throw new Error(`réseau : ${networkCode(e)}`);
    }

    if (res.status === 304) return { status: 'not-modified' };
    if (res.status < 200 || res.status > 299) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`HTTP ${res.status}`);
    }

    const announced = Number(res.headers.get('content-length'));
    if (Number.isFinite(announced) && announced > maxBytes) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error('Flux ICS trop volumineux');
    }

    let text: string;
    try {
        text = await readCapped(res, maxBytes);
    } catch (e) {
        if ((e as Error)?.message === 'Flux ICS trop volumineux') throw e;
        if (isTimeout(e)) throw new Error(timeoutLabel);
        throw new Error(`réseau : ${networkCode(e)}`);
    }
    // Un lien Outlook expiré renvoie une page de connexion HTML en 200.
    if (!/BEGIN:VCALENDAR/i.test(text.slice(0, 4096)))
        throw new Error('Ce lien ne renvoie pas un agenda ICS');

    return {
        status: 'ok',
        text,
        etag: res.headers.get('etag'),
        lastModified: res.headers.get('last-modified'),
    };
}
