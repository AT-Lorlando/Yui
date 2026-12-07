/**
 * `data/config/llm.json` — lu à chaque appel (cache par mtime), donc un
 * changement fait dans l'app s'applique à la requête suivante, sans
 * redémarrage. Absent : config migrée des anciens réglages (`settings.json
 * llm`) et du .env, non écrite avant la première modification. Illisible :
 * la migration sert de repli (journalisé), le fichier n'est jamais écrasé
 * sans demande.
 */
import * as fs from 'fs';
import * as path from 'path';
import { dataPath } from '@yui/shared';
import Logger from '../../logger';
import { migrateLegacy, normalizeLlmConfig, type LlmConfig } from './config';

function file(): string {
    return dataPath('llm.json');
}

function legacySettingsLlm(): unknown {
    try {
        const raw = JSON.parse(
            fs.readFileSync(dataPath('settings.json'), 'utf8'),
        );
        return raw?.llm;
    } catch {
        return undefined;
    }
}

let cache: { mtimeMs: number; cfg: LlmConfig } | null = null;
let warned = false;

/** Config effective (jamais d'exception). */
export function getLlmConfig(): LlmConfig {
    const f = file();
    let mtimeMs: number;
    try {
        mtimeMs = fs.statSync(f).mtimeMs;
    } catch {
        cache = null;
        return migrateLegacy(legacySettingsLlm(), process.env);
    }
    if (cache && cache.mtimeMs === mtimeMs) return cache.cfg;
    try {
        const cfg = normalizeLlmConfig(JSON.parse(fs.readFileSync(f, 'utf8')));
        cache = { mtimeMs, cfg };
        warned = false;
        return cfg;
    } catch (e) {
        if (!warned) {
            Logger.warn(
                `[llm] llm.json illisible (${
                    e instanceof Error ? e.message : e
                }) — anciens réglages utilisés`,
            );
            warned = true;
        }
        return migrateLegacy(legacySettingsLlm(), process.env);
    }
}

/** Le fichier existe-t-il (sinon la config affichée est la migration) ? */
export function llmConfigSaved(): boolean {
    return fs.existsSync(file());
}

/** Valide puis écrit (`.tmp` + rename). Lève `LlmConfigError`. */
export function saveLlmConfig(raw: unknown): LlmConfig {
    const cfg = normalizeLlmConfig(raw);
    const f = file();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
    fs.renameSync(tmp, f);
    cache = null;
    return cfg;
}
