import express from 'express';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Mises à jour de l'app Android (APK sideloadé).
 *
 * `mobile/scripts/release-android.sh` (lancé par Koya) dépose dans
 * YUI_DOWNLOAD_DIR :
 *   - l'APK à la racine (`yui-AAAAMMJJ-HHMM.apk`, déjà servi par /downloads)
 *     et sa fiche `updates/apk.json` ;
 *   - le bundle web zippé `updates/yui-web-<version>.zip` et sa fiche
 *     `updates/web.json`.
 * Les deux fiches portent l'empreinte du natif (`nativeHash`) : l'app
 * n'applique un bundle web que s'il a été construit pour SON natif, et ne
 * propose l'APK que si le natif a changé.
 *
 * Public, comme /downloads : l'app le lit avant même d'avoir un jeton valide.
 */

export interface ApkRelease {
    versionCode: number;
    versionName: string;
    file: string;
    sha256: string;
    size: number;
    nativeHash: string;
    builtAt: string;
    url: string;
}

export interface WebRelease {
    version: string;
    file: string;
    sha256: string;
    size: number;
    nativeHash: string;
    builtAt: string;
    url: string;
}

export interface UpdateManifest {
    apk: ApkRelease | null;
    web: WebRelease | null;
}

const SHA256 = /^[0-9a-f]{64}$/;
const SAFE_FILE = /^[\w.-]{1,128}$/;
const SAFE_TOKEN = /^[\w.-]{1,64}$/;

function str(v: unknown, re: RegExp): string | null {
    return typeof v === 'string' && re.test(v) ? v : null;
}

/** Fiche APK validée, ou null si incomplète/illisible. */
export function normalizeApk(raw: unknown): ApkRelease | null {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    const file = str(r.file, SAFE_FILE);
    const sha256 = str(r.sha256, SHA256);
    const nativeHash = str(r.nativeHash, SAFE_TOKEN);
    const versionName = str(r.versionName, SAFE_TOKEN);
    const versionCode = r.versionCode;
    if (
        !file ||
        !file.endsWith('.apk') ||
        !sha256 ||
        !nativeHash ||
        !versionName ||
        typeof versionCode !== 'number' ||
        !Number.isInteger(versionCode) ||
        versionCode < 1
    )
        return null;
    return {
        versionCode,
        versionName,
        file,
        sha256,
        size: typeof r.size === 'number' ? r.size : 0,
        nativeHash,
        builtAt: typeof r.builtAt === 'string' ? r.builtAt : '',
        url: `/downloads/${file}`,
    };
}

/** Fiche du bundle web validée, ou null. */
export function normalizeWeb(raw: unknown): WebRelease | null {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    const file = str(r.file, SAFE_FILE);
    const sha256 = str(r.sha256, SHA256);
    const nativeHash = str(r.nativeHash, SAFE_TOKEN);
    const version = str(r.version, SAFE_TOKEN);
    if (!file || !file.endsWith('.zip') || !sha256 || !nativeHash || !version)
        return null;
    return {
        version,
        file,
        sha256,
        size: typeof r.size === 'number' ? r.size : 0,
        nativeHash,
        builtAt: typeof r.builtAt === 'string' ? r.builtAt : '',
        url: `/app/update/files/${file}`,
    };
}

function readJson(file: string): unknown {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
}

/**
 * Lit les deux fiches. Une fiche dont le fichier a disparu est ignorée
 * (mieux vaut « rien de neuf » qu'un téléchargement en 404).
 */
export function readUpdateManifest(downloadDir: string): UpdateManifest {
    const updatesDir = path.join(downloadDir, 'updates');
    const exists = (f: string) => {
        try {
            return fs.statSync(f).isFile();
        } catch {
            return false;
        }
    };
    let apk = normalizeApk(readJson(path.join(updatesDir, 'apk.json')));
    if (apk && !exists(path.join(downloadDir, apk.file))) apk = null;
    let web = normalizeWeb(readJson(path.join(updatesDir, 'web.json')));
    if (web && !exists(path.join(updatesDir, web.file))) web = null;
    return { apk, web };
}

export function appUpdateRoutes(downloadDir: string): express.Router {
    const r = express.Router();

    r.get('/app/update', (_req: any, res: any) => {
        res.set('Cache-Control', 'no-store');
        res.json(readUpdateManifest(downloadDir));
    });

    r.get('/app/update/files/:file', (req: any, res: any) => {
        // basename + liste blanche : impossible de sortir de updates/.
        const name = path.basename(String(req.params.file));
        if (!SAFE_FILE.test(name) || !name.endsWith('.zip'))
            return res.status(404).json({ error: 'introuvable' });
        const full = path.join(downloadDir, 'updates', name);
        try {
            if (!fs.statSync(full).isFile()) throw new Error('not a file');
        } catch {
            return res.status(404).json({ error: `"${name}" introuvable` });
        }
        res.download(full, name);
    });

    return r;
}
