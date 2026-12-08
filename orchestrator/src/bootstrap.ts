// orchestrator/src/bootstrap.ts
//
// MUST be the first import of the process. Loads .env, resolves
// data/settings.json (precedence json > env > default), and writes the resolved
// values back into process.env so every downstream consumer — the winston
// logger (@yui/shared, reads process.env.LOG_LEVEL at load), presence,
// conversations, TTS, env.ts — reads a single source of truth with no per-call
// wiring. See docs/superpowers/specs/2026-06-15-app-editable-config-design.md.
import dotenv from 'dotenv';
dotenv.config({ path: '.env' });

import { migrateDataLayout } from './orchestrator/dataMigration';
import { initSettings, getSettings, applyToEnv } from './settings';
import {
    applyOrchestratorEnv,
    importFromEnv,
    loadIntegrations,
    writeIntegrations,
} from './orchestrator/integrations';
import { INTEGRATIONS_CATALOG } from './orchestrator/configCatalog';

// Relocate any flat data/ files into shared/ config/ state/ before anything
// reads them (settings.json now lives in data/config/).
migrateDataLayout();

initSettings();
applyToEnv(getSettings());

// Adresses d'appareils (data/config/integrations.json, page Intégrations du
// Studio). Une valeur encore dans le .env y est recopiée une fois, puis le
// fichier fait foi. Les clés « orchestrator » passent dans process.env AVANT
// tout module qui les lit au chargement (env.ts, presence.ts) ; les serveurs
// MCP en héritent à leur lancement.
const integrations = loadIntegrations();
const { map, imported } = importFromEnv(
    integrations,
    INTEGRATIONS_CATALOG,
    process.env,
);
if (imported.length) {
    writeIntegrations(map);
    console.log(
        `[integrations] importé du .env vers data/config/integrations.json : ${imported.join(
            ', ',
        )} — ces lignes du .env ne servent plus`,
    );
}
applyOrchestratorEnv(map);

export {};
