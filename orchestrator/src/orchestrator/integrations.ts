// orchestrator/src/orchestrator/integrations.ts
//
// App-editable connection config (family B of the .env split — see
// docs/superpowers/specs/2026-06-15-app-editable-config-design.md).
//
// data/integrations.json maps each MCP server to env vars injected at its spawn:
//   { "mcp-hue": { "HUE_BRIDGE_IP": "10.0.0.42" }, ... }
// These take precedence over the package's own dotenv load (dotenv never
// overrides an already-set var), so editing this file + respawning the server
// is enough to repoint a device — no .env edit, no full restart.
import * as fs from 'fs';
import * as path from 'path';
import { dataRoot } from '@yui/shared';
import type { McpServerConfig } from './types';

export type IntegrationsMap = Record<string, Record<string, string>>;

const FILENAME = 'integrations.json';
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]*$/;
const SENSITIVE_RE = /(TOKEN|SECRET|KEY|PASS|REFRESH|CREDENTIAL)/i;

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Pure: returns new server configs with `env` populated from the map.
 * Les adresses partagées (entrée « orchestrator » : bridges Hue et Nuki…) vont
 * à tous nos paquets. Pas aux paquets tiers (npx) : un `env` leur ouvrirait
 * l'environnement complet, secrets compris (cf. connectServer).
 */
export function applyIntegrations(
    servers: McpServerConfig[],
    map: IntegrationsMap,
): McpServerConfig[] {
    return servers.map((s) => {
        const shared = s.command === 'node' ? map.orchestrator : undefined;
        const env = { ...shared, ...map[s.name] };
        return Object.keys(env).length ? { ...s, env } : { ...s };
    });
}

/** Returns a list of human-readable validation errors (empty = valid). */
export function validateIntegrations(
    map: IntegrationsMap,
    secretKeys: ReadonlySet<string> = new Set(),
): string[] {
    const errors: string[] = [];
    if (!isPlainObject(map)) return ['integrations must be an object'];

    for (const [server, entry] of Object.entries(map)) {
        if (!isPlainObject(entry)) {
            errors.push(`"${server}" must map to an object of env vars`);
            continue;
        }
        for (const [key, value] of Object.entries(entry)) {
            if (!ENV_KEY_RE.test(key))
                errors.push(`"${server}.${key}" must be UPPER_SNAKE_CASE`);
            else if (SENSITIVE_RE.test(key) || secretKeys.has(key))
                errors.push(
                    `${key} est un secret : il reste dans le .env du serveur`,
                );
            if (typeof value !== 'string' && typeof value !== 'number')
                errors.push(`"${server}.${key}" must be a string or number`);
        }
    }
    return errors;
}

/**
 * Applique l'entrée « orchestrator » (clés lues par l'orchestrateur lui-même)
 * à process.env — au boot et après chaque sauvegarde. Une valeur vide efface
 * la clé. Pur sur `env` (injectable pour les tests).
 */
export function applyOrchestratorEnv(
    map: IntegrationsMap,
    env: NodeJS.ProcessEnv = process.env,
    server = 'orchestrator',
): string[] {
    const entry = map[server] ?? {};
    const applied: string[] = [];
    for (const [key, value] of Object.entries(entry)) {
        if (!ENV_KEY_RE.test(key)) continue;
        if (value === '' || value === undefined) delete env[key];
        else env[key] = String(value);
        applied.push(key);
    }
    return applied;
}

/**
 * Recopie dans la carte les clés NON secrètes du catalogue encore posées dans
 * le .env (au boot) : integrations.json devient la source, la ligne du .env
 * peut partir. Une clé déjà présente dans le fichier (même vide = effacée
 * exprès) n'est jamais écrasée. Pur.
 */
export function importFromEnv(
    map: IntegrationsMap,
    catalog: Record<string, { key: string; secret?: boolean }[]>,
    env: Record<string, string | undefined>,
): { map: IntegrationsMap; imported: string[] } {
    const next: IntegrationsMap = { ...map };
    const imported: string[] = [];
    for (const [server, keys] of Object.entries(catalog)) {
        for (const { key, secret } of keys) {
            if (secret || SENSITIVE_RE.test(key)) continue;
            const value = env[key];
            if (!value) continue;
            if (next[server] && key in next[server]) continue;
            next[server] = { ...(next[server] ?? {}), [key]: value };
            imported.push(key);
        }
    }
    return { map: imported.length ? next : map, imported };
}

/** Mask sensitive values (in case a token slipped in) for GET responses. */
export function maskIntegrations(map: IntegrationsMap): IntegrationsMap {
    const out: IntegrationsMap = {};
    for (const [server, entry] of Object.entries(map)) {
        out[server] = {};
        for (const [key, value] of Object.entries(entry)) {
            out[server][key] = SENSITIVE_RE.test(key) ? '••••••' : value;
        }
    }
    return out;
}

function fileFor(dir: string): string {
    return path.join(dir, FILENAME);
}

/** Read integrations.json (missing/invalid → {}). */
export function loadIntegrations(opts?: { dir?: string }): IntegrationsMap {
    const file = fileFor(opts?.dir ?? path.join(dataRoot(), 'config'));
    if (!fs.existsSync(file)) return {};
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        return isPlainObject(parsed) ? (parsed as IntegrationsMap) : {};
    } catch {
        return {};
    }
}

/** Coerce numbers to strings so on-disk values are always env-shaped. */
function normalize(map: IntegrationsMap): IntegrationsMap {
    const out: IntegrationsMap = {};
    for (const [server, entry] of Object.entries(map)) {
        out[server] = {};
        for (const [key, value] of Object.entries(entry)) {
            out[server][key] = String(value);
        }
    }
    return out;
}

/**
 * Validate a patch, deep-merge it per server into integrations.json, persist,
 * and return the full resolved map. Throws on invalid input.
 */
export function saveIntegrations(
    patch: IntegrationsMap,
    opts?: { dir?: string; secretKeys?: ReadonlySet<string> },
): IntegrationsMap {
    const errors = validateIntegrations(patch, opts?.secretKeys);
    if (errors.length) throw new Error(errors.join('; '));

    const dir = opts?.dir ?? path.join(dataRoot(), 'config');
    const current = loadIntegrations({ dir });
    const next: IntegrationsMap = { ...current };
    for (const [server, entry] of Object.entries(patch)) {
        next[server] = { ...(next[server] ?? {}), ...entry };
    }
    return writeIntegrations(next, { dir });
}

/** Écrit la carte entière (tmp + rename) et la renvoie normalisée. */
export function writeIntegrations(
    map: IntegrationsMap,
    opts?: { dir?: string },
): IntegrationsMap {
    const dir = opts?.dir ?? path.join(dataRoot(), 'config');
    const normalized = normalize(map);
    fs.mkdirSync(dir, { recursive: true });
    const file = fileFor(dir);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(normalized, null, 2));
    fs.renameSync(`${file}.tmp`, file);
    return normalized;
}
