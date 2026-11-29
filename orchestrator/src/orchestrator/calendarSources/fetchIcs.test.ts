// Lecture HTTP d'un flux ICS : en-têtes conditionnels, erreurs sans URL.
import assert from 'assert';
import { fetchIcs } from './fetchIcs';

const URL_ = 'https://h.example/cal/secret-token/x.ics?key=hush';
const ICS = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n';

type Call = { url: string; init: RequestInit };

function fake(respond: (call: Call) => Response | Promise<Response>): {
    fetch: typeof fetch;
    calls: Call[];
} {
    const calls: Call[] = [];
    const f = (async (url: unknown, init?: RequestInit) => {
        const call = { url: String(url), init: init ?? {} };
        calls.push(call);
        return respond(call);
    }) as unknown as typeof fetch;
    return { fetch: f, calls };
}

function header(init: RequestInit, name: string): string | null {
    const h = new Headers(init.headers as HeadersInit | undefined);
    return h.get(name);
}

function safe(msg: string): void {
    assert.ok(!msg.includes('secret-token'), msg);
    assert.ok(!msg.includes('h.example'), msg);
    assert.ok(!msg.includes('hush'), msg);
}

async function expectError(
    deps: Parameters<typeof fetchIcs>[2],
    re: RegExp,
): Promise<void> {
    let msg = '';
    try {
        await fetchIcs(URL_, {}, deps);
    } catch (e) {
        msg = (e as Error).message;
    }
    assert.match(msg, re);
    safe(msg);
}

async function run(): Promise<void> {
    // 200 → ok avec etag / last-modified ; pas d'en-tête conditionnel
    {
        const f = fake(
            () =>
                new Response(ICS, {
                    status: 200,
                    headers: {
                        ETag: '"v1"',
                        'Last-Modified': 'Sat, 28 Nov 2026 10:00:00 GMT',
                    },
                }),
        );
        const res = await fetchIcs(URL_, {}, { fetch: f.fetch });
        assert.deepStrictEqual(res, {
            status: 'ok',
            text: ICS,
            etag: '"v1"',
            lastModified: 'Sat, 28 Nov 2026 10:00:00 GMT',
        });
        assert.strictEqual(f.calls[0].url, URL_);
        assert.strictEqual(header(f.calls[0].init, 'If-None-Match'), null);
        assert.strictEqual(header(f.calls[0].init, 'If-Modified-Since'), null);
        assert.ok(f.calls[0].init.signal, 'signal de délai');
    }
    // En-têtes conditionnels envoyés ; 304 → not-modified
    {
        const f = fake(() => new Response(null, { status: 304 }));
        const res = await fetchIcs(
            URL_,
            { etag: '"v1"', lastModified: 'Sat, 28 Nov 2026 10:00:00 GMT' },
            { fetch: f.fetch },
        );
        assert.deepStrictEqual(res, { status: 'not-modified' });
        assert.strictEqual(header(f.calls[0].init, 'If-None-Match'), '"v1"');
        assert.strictEqual(
            header(f.calls[0].init, 'If-Modified-Since'),
            'Sat, 28 Nov 2026 10:00:00 GMT',
        );
    }
    // 200 sans etag → null
    {
        const f = fake(() => new Response(ICS, { status: 200 }));
        const res = await fetchIcs(URL_, {}, { fetch: f.fetch });
        assert.ok(res.status === 'ok' && res.etag === null);
    }

    // HTTP 404 / 401
    await expectError(
        { fetch: fake(() => new Response('nope', { status: 404 })).fetch },
        /^HTTP 404$/,
    );
    await expectError(
        { fetch: fake(() => new Response('nope', { status: 401 })).fetch },
        /^HTTP 401$/,
    );
    // Délai dépassé (vrai timer, 30 ms)
    await expectError(
        {
            timeoutMs: 30,
            fetch: fake(
                (call) =>
                    new Promise<Response>((_, reject) => {
                        call.init.signal?.addEventListener('abort', () => {
                            const err = new Error(
                                `The operation was aborted for ${URL_}`,
                            );
                            err.name = 'TimeoutError';
                            reject(err);
                        });
                    }),
            ).fetch,
        },
        /^délai dépassé \(20 s\)$|^délai dépassé/,
    );
    // AbortError aussi
    await expectError(
        {
            fetch: fake(() => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                throw err;
            }).fetch,
        },
        /^délai dépassé/,
    );
    // Erreur réseau : seul le code de cause est gardé
    await expectError(
        {
            fetch: fake(() => {
                const err = new TypeError(
                    `fetch failed ${URL_}`,
                ) as TypeError & {
                    cause?: unknown;
                };
                err.cause = {
                    code: 'ENOTFOUND',
                    message: `getaddrinfo ENOTFOUND h.example`,
                };
                throw err;
            }).fetch,
        },
        /^réseau : ENOTFOUND$/,
    );
    await expectError(
        {
            fetch: fake(() => {
                throw new TypeError(`fetch failed ${URL_}`);
            }).fetch,
        },
        /^réseau : erreur$/,
    );
    // Page HTML (lien Outlook expiré) en 200
    await expectError(
        {
            fetch: fake(
                () =>
                    new Response(
                        `<!DOCTYPE html><html><body>Connexion — ${URL_}</body></html>`,
                        {
                            status: 200,
                            headers: { 'Content-Type': 'text/html' },
                        },
                    ),
            ).fetch,
        },
        /^Ce lien ne renvoie pas un agenda ICS$/,
    );
    // Trop volumineux (Content-Length annoncé, puis corps réel)
    await expectError(
        {
            maxBytes: 100,
            fetch: fake(
                () =>
                    new Response(ICS + 'X'.repeat(200), {
                        status: 200,
                        headers: { 'Content-Length': '1000000' },
                    }),
            ).fetch,
        },
        /^Flux ICS trop volumineux$/,
    );
    await expectError(
        {
            maxBytes: 100,
            fetch: fake(
                () => new Response(ICS + 'X'.repeat(200), { status: 200 }),
            ).fetch,
        },
        /^Flux ICS trop volumineux$/,
    );
}

run()
    .then(() => console.log('calendarSources/fetchIcs.test OK'))
    .catch((e) => {
        console.error(e);
        process.exit(1);
    });
