import assert from 'assert';
import express from 'express';
import * as fs from 'fs';
import http from 'http';
import * as os from 'os';
import * as path from 'path';
import {
    appUpdateRoutes,
    normalizeApk,
    normalizeWeb,
    readUpdateManifest,
} from './appUpdate';

const SHA = 'a'.repeat(64);

// ── Validation pure ──────────────────────────────────────────────────────────
const apk = {
    versionCode: 1520000,
    versionName: '20261209-1530',
    file: 'yui-20261209-1530.apk',
    sha256: SHA,
    size: 10,
    nativeHash: 'abc123',
    builtAt: '2026-12-09T15:30:00Z',
};
assert.deepStrictEqual(normalizeApk(apk), {
    ...apk,
    url: '/downloads/yui-20261209-1530.apk',
});
assert.strictEqual(normalizeApk({ ...apk, versionCode: 0 }), null);
assert.strictEqual(normalizeApk({ ...apk, versionCode: 1.5 }), null);
assert.strictEqual(normalizeApk({ ...apk, file: '../x.apk' }), null);
assert.strictEqual(normalizeApk({ ...apk, file: 'x.zip' }), null);
assert.strictEqual(normalizeApk({ ...apk, sha256: 'nope' }), null);
assert.strictEqual(normalizeApk({ ...apk, nativeHash: '' }), null);
assert.strictEqual(normalizeApk(null), null);

const web = {
    version: '20261209-1530-abc1234',
    file: 'yui-web-20261209-1530-abc1234.zip',
    sha256: SHA,
    size: 20,
    nativeHash: 'abc123',
    builtAt: '2026-12-09T15:30:00Z',
};
assert.deepStrictEqual(normalizeWeb(web), {
    ...web,
    url: '/app/update/files/yui-web-20261209-1530-abc1234.zip',
});
assert.strictEqual(normalizeWeb({ ...web, file: 'x.apk' }), null);
assert.strictEqual(normalizeWeb({ ...web, version: 'a b' }), null);
assert.strictEqual(normalizeWeb('x'), null);

// ── Lecture du dossier + routes ──────────────────────────────────────────────
async function run(): Promise<void> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-update-'));
    try {
        // Dossier vide : rien à proposer.
        assert.deepStrictEqual(readUpdateManifest(dir), {
            apk: null,
            web: null,
        });

        fs.mkdirSync(path.join(dir, 'updates'));
        fs.writeFileSync(
            path.join(dir, 'updates', 'apk.json'),
            JSON.stringify(apk),
        );
        fs.writeFileSync(
            path.join(dir, 'updates', 'web.json'),
            JSON.stringify(web),
        );
        // Fiches présentes mais fichiers absents : ignorées.
        assert.deepStrictEqual(readUpdateManifest(dir), {
            apk: null,
            web: null,
        });

        fs.writeFileSync(path.join(dir, apk.file), 'apk');
        fs.writeFileSync(path.join(dir, 'updates', web.file), 'zip');
        fs.writeFileSync(path.join(dir, 'updates', 'apk.json.bak'), 'x');
        const m = readUpdateManifest(dir);
        assert.strictEqual(m.apk?.versionCode, 1520000);
        assert.strictEqual(m.web?.version, web.version);

        // Fiche illisible : ignorée, jamais d'exception.
        fs.writeFileSync(path.join(dir, 'updates', 'web.json'), '{oops');
        assert.strictEqual(readUpdateManifest(dir).web, null);
        fs.writeFileSync(
            path.join(dir, 'updates', 'web.json'),
            JSON.stringify(web),
        );

        const app = express();
        app.use('/', appUpdateRoutes(dir));
        const server = http.createServer(app);
        await new Promise<void>((r) => server.listen(0, r));
        const port = (server.address() as any).port;
        const get = (p: string) => fetch(`http://127.0.0.1:${port}${p}`);
        try {
            const res = await get('/app/update');
            assert.strictEqual(res.status, 200);
            const body: any = await res.json();
            assert.strictEqual(body.apk.url, `/downloads/${apk.file}`);
            assert.strictEqual(body.web.url, `/app/update/files/${web.file}`);

            const zip = await get(`/app/update/files/${web.file}`);
            assert.strictEqual(zip.status, 200);
            assert.strictEqual(await zip.text(), 'zip');
            // Hors .zip, traversée, absent : 404.
            assert.strictEqual(
                (await get('/app/update/files/apk.json')).status,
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
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

run().then(
    () => console.log('appUpdate: ok'),
    (e) => {
        console.error(e);
        process.exit(1);
    },
);
