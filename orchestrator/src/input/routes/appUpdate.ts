import express from 'express';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Mises à jour de l'app Android, au format du module partagé @kaji/app-update
 * (`kaji-app-update release`, lancé par Koya, publie dans
 * `YUI_DOWNLOAD_DIR/updates` : `latest.json` + l'APK + le zip de l'interface).
 *
 *   GET /app/update/latest       → `{schema, web, apk}`, chaque entrée avec son `url`
 *   GET /app/update/files/:file  → le zip ou l'APK
 *
 * Publics, comme /downloads : Capgo télécharge le zip sans en-tête
 * d'autorisation. Ne jamais les mettre derrière requireAuth.
 *
 * Même logique que `readLatest` / `resolveFile` de `@kaji/app-update/server`,
 * réécrite ici parce que l'orchestrateur est compilé en CommonJS et que le
 * module est ESM (et pour ne pas faire dépendre son build du dépôt privé).
 */

export interface WebEntry {
    version: string;
    native: string;
    file: string;
    sha256: string;
    size: number;
    builtAt: string;
    url?: string;
}

export interface ApkEntry extends WebEntry {
    versionCode: number;
    signer?: string;
}

export interface Latest {
    schema: 1;
    web: WebEntry | null;
    apk: ApkEntry | null;
}

const SHA256 = /^[0-9a-f]{64}$/;
const NATIVE = /^[0-9a-f]{16}$/;
const SAFE_FILE = /^[\w.-]+$/;
const WEB_VERSION = /^\d{8}-\d{4}(-\w+)?$/;
const APK_VERSION = /^\d{8}-\d{4}$/;
const TYPES: Record<string, string> = {
    '.apk': 'application/vnd.android.package-archive',
    '.zip': 'application/zip',
};

export function isSafeFile(name: unknown): name is string {
    return (
        typeof name === 'string' && SAFE_FILE.test(name) && !/^\.+$/.test(name)
    );
}

function common(e: any): boolean {
    return (
        !!e &&
        typeof e === 'object' &&
        NATIVE.test(e.native) &&
        isSafeFile(e.file) &&
        SHA256.test(e.sha256) &&
        Number.isInteger(e.size) &&
        e.size > 0 &&
        typeof e.builtAt === 'string'
    );
}

export function parseWebEntry(e: any): WebEntry | null {
    if (!common(e) || !WEB_VERSION.test(e.version) || !e.file.endsWith('.zip'))
        return null;
    const { version, native, file, sha256, size, builtAt } = e;
    return { version, native, file, sha256, size, builtAt };
}

export function parseApkEntry(e: any): ApkEntry | null {
    if (!common(e) || !APK_VERSION.test(e.version) || !e.file.endsWith('.apk'))
        return null;
    if (!Number.isInteger(e.versionCode) || e.versionCode <= 0) return null;
    const { version, versionCode, native, file, sha256, size, builtAt } = e;
    const out: ApkEntry = {
        version,
        versionCode,
        native,
        file,
        sha256,
        size,
        builtAt,
    };
    if (SHA256.test(e.signer ?? '')) out.signer = e.signer;
    return out;
}

/**
 * Ce que l'app reçoit : entrées invalides ou dont le fichier manque retirées
 * (mieux vaut « rien de neuf » qu'un téléchargement en 404). Ne lève jamais.
 */
export function readLatest(dir: string, filesBase: string): Latest {
    let raw: any = null;
    try {
        raw = JSON.parse(
            fs.readFileSync(path.join(dir, 'latest.json'), 'utf8'),
        );
    } catch {
        // absent ou illisible
    }
    const ok = raw && typeof raw === 'object' && (raw.schema ?? 1) === 1;
    const base = filesBase.replace(/\/+$/, '');
    const withUrl = <T extends WebEntry>(e: T | null): T | null =>
        e && fs.existsSync(path.join(dir, e.file))
            ? { ...e, url: `${base}/${e.file}` }
            : null;
    return {
        schema: 1,
        web: ok ? withUrl(parseWebEntry(raw.web)) : null,
        apk: ok ? withUrl(parseApkEntry(raw.apk)) : null,
    };
}

/** Chemin et type d'un fichier téléchargeable, ou null. */
export function resolveFile(
    dir: string,
    name: string,
): { path: string; contentType: string } | null {
    if (!isSafeFile(name)) return null;
    const contentType = TYPES[path.extname(name)];
    if (!contentType) return null;
    const full = path.join(dir, name);
    try {
        if (!fs.statSync(full).isFile()) return null;
    } catch {
        return null;
    }
    return { path: full, contentType };
}

/** Dossier où Koya publie les artefacts de Yui (dépôt d'artefacts, KOYA_APK_DIR). */
export const KOYA_APK_DIR = '/data/koya-artifacts/apk/yui';

/**
 * Dossier servi : celui de Koya dès qu'il contient une publication, sinon
 * l'ancien `<downloadDir>/updates`. YUI_UPDATES_DIR force un dossier.
 * Transition : les apps qui interrogent encore cette route reçoivent ainsi
 * l'interface qui les fait basculer sur le manifeste de Koya.
 */
export function updatesDir(downloadDir: string): string {
    if (process.env.YUI_UPDATES_DIR) return process.env.YUI_UPDATES_DIR;
    if (fs.existsSync(path.join(KOYA_APK_DIR, 'latest.json')))
        return KOYA_APK_DIR;
    return path.join(downloadDir, 'updates');
}

export function appUpdateRoutes(downloadDir: string): express.Router {
    const r = express.Router();

    r.get('/app/update/latest', (_req: any, res: any) => {
        res.set('Cache-Control', 'no-store');
        res.json(readLatest(updatesDir(downloadDir), '/app/update/files'));
    });

    r.get('/app/update/files/:file', (req: any, res: any) => {
        const f = resolveFile(updatesDir(downloadDir), String(req.params.file));
        if (!f) return res.status(404).json({ error: 'introuvable' });
        res.set('Content-Type', f.contentType);
        // nommé par version : jamais réécrit
        res.set('Cache-Control', 'public, max-age=31536000, immutable');
        res.sendFile(f.path);
    });

    return r;
}
