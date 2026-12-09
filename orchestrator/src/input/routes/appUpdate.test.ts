import assert from 'assert';
import express from 'express';
import * as fs from 'fs';
import http from 'http';
import * as os from 'os';
import * as path from 'path';
import {
    appUpdateRoutes,
    parseApkEntry,
    parseWebEntry,
    readLatest,
    resolveFile,
} from './appUpdate';

const SHA = 'a'.repeat(64);
const NATIVE = 'abcdef0123456789';

// ── Validation pure (mêmes règles que @kaji/app-update/core) ────────────────
const apk = {
    version: '20261209-1530',
    versionCode: 29947530,
    native: NATIVE,
    file: 'yui-20261209-1530.apk',
    sha256: SHA,
    size: 10,
    builtAt: '2026-12-09T15:30:00Z',
};
assert.deepStrictEqual(parseApkEntry(apk), apk);
assert.strictEqual(
    parseApkEntry({ ...apk, signer: 'b'.repeat(64) })?.signer,
    'b'.repeat(64),
);
assert.strictEqual(
    parseApkEntry({ ...apk, signer: 'nope' })?.signer,
    undefined,
);
assert.strictEqual(parseApkEntry({ ...apk, versionCode: 0 }), null);
assert.strictEqual(parseApkEntry({ ...apk, versionCode: 1.5 }), null);
assert.strictEqual(parseApkEntry({ ...apk, file: '../x.apk' }), null);
assert.strictEqual(parseApkEntry({ ...apk, file: 'x.zip' }), null);
assert.strictEqual(parseApkEntry({ ...apk, sha256: SHA.toUpperCase() }), null);
assert.strictEqual(parseApkEntry({ ...apk, native: 'short' }), null);
assert.strictEqual(parseApkEntry(null), null);

const web = {
    version: '20261209-1530-abc1234',
    native: NATIVE,
    file: 'yui-web-20261209-1530-abc1234.zip',
    sha256: SHA,
    size: 20,
    builtAt: '2026-12-09T15:30:00Z',
};
assert.deepStrictEqual(parseWebEntry(web), web);
assert.strictEqual(parseWebEntry({ ...web, file: 'x.apk' }), null);
assert.strictEqual(parseWebEntry({ ...web, version: 'a b' }), null);
assert.strictEqual(parseWebEntry('x'), null);

// ── Lecture du dossier + routes ──────────────────────────────────────────────
async function run(): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-update-'));
    const dir = path.join(root, 'updates');
    try {
        // Rien de publié : rien à proposer.
        assert.deepStrictEqual(readLatest(dir, '/f'), {
            schema: 1,
            web: null,
            apk: null,
        });

        fs.mkdirSync(dir);
        fs.writeFileSync(
            path.join(dir, 'latest.json'),
            JSON.stringify({ schema: 1, web, apk }),
        );
        // Fiche présente mais fichiers absents : ignorée.
        assert.deepStrictEqual(readLatest(dir, '/f'), {
            schema: 1,
            web: null,
            apk: null,
        });

        fs.writeFileSync(path.join(dir, apk.file), 'apk');
        fs.writeFileSync(path.join(dir, web.file), 'zip');
        const m = readLatest(dir, '/app/update/files/');
        assert.strictEqual(m.apk?.url, `/app/update/files/${apk.file}`);
        assert.strictEqual(m.web?.url, `/app/update/files/${web.file}`);

        // Autre schéma ou fiche illisible : rien, jamais d'exception.
        fs.writeFileSync(
            path.join(dir, 'latest.json'),
            JSON.stringify({ schema: 2, web, apk }),
        );
        assert.strictEqual(readLatest(dir, '/f').web, null);
        fs.writeFileSync(path.join(dir, 'latest.json'), '{oops');
        assert.strictEqual(readLatest(dir, '/f').apk, null);
        fs.writeFileSync(
            path.join(dir, 'latest.json'),
            JSON.stringify({ schema: 1, web, apk }),
        );

        assert.strictEqual(resolveFile(dir, 'latest.json'), null);
        assert.strictEqual(resolveFile(dir, '../x.zip'), null);
        assert.strictEqual(
            resolveFile(dir, apk.file)?.contentType,
            'application/vnd.android.package-archive',
        );

        const app = express();
        app.use('/', appUpdateRoutes(root));
        const server = http.createServer(app);
        await new Promise<void>((r) => server.listen(0, r));
        const port = (server.address() as any).port;
        const get = (p: string) => fetch(`http://127.0.0.1:${port}${p}`);
        try {
            const res = await get('/app/update/latest');
            assert.strictEqual(res.status, 200);
            assert.strictEqual(res.headers.get('cache-control'), 'no-store');
            const body: any = await res.json();
            assert.strictEqual(body.apk.url, `/app/update/files/${apk.file}`);
            assert.strictEqual(body.web.url, `/app/update/files/${web.file}`);

            const zip = await get(`/app/update/files/${web.file}`);
            assert.strictEqual(zip.status, 200);
            assert.strictEqual(
                zip.headers.get('content-type'),
                'application/zip',
            );
            assert.strictEqual(await zip.text(), 'zip');
            const apkRes = await get(`/app/update/files/${apk.file}`);
            assert.strictEqual(
                apkRes.headers.get('content-type'),
                'application/vnd.android.package-archive',
            );
            // La fiche elle-même, traversée, absent : 404.
            assert.strictEqual(
                (await get('/app/update/files/latest.json')).status,
                404,
            );
            assert.strictEqual(
                (await get('/app/update/files/..%2F' + apk.file)).status,
                404,
            );
            assert.strictEqual(
                (await get('/app/update/files/nope.zip')).status,
                404,
            );
        } finally {
            server.close();
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

run().then(
    () => console.log('appUpdate: ok'),
    (e) => {
        console.error(e);
        process.exit(1);
    },
);
