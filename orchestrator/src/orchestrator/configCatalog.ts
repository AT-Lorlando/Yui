// orchestrator/src/orchestrator/configCatalog.ts
//
// What the orchestrator EXPECTS — surfaced to the app so the front can render
// placeholders instead of having the user guess. Two catalogs:
//   - expectedDomains(): the domain prompt files the orchestrator can load,
//     derived from SERVER_GROUPS (so the front lists the domain slots even when
//     the .md doesn't exist yet).
//   - INTEGRATIONS_CATALOG: per-MCP-server connection env vars, with examples
//     and a `secret` flag (secrets stay in .env — shown read-only on the front).
import * as path from 'path';
import { SERVER_GROUPS } from './serverGroups';

export interface ExpectedDomain {
    domain: string; // manifest domain id (basename of the file, sans .md)
    file: string; // conventional prompt file, e.g. "domotique.md"
    groups: string[]; // server-group names that trigger this domain prompt
}

/** Distinct domain prompt files + the groups that trigger each. Pure. */
export function expectedDomains(): ExpectedDomain[] {
    const byFile = new Map<string, ExpectedDomain>();
    for (const g of SERVER_GROUPS) {
        if (!g.promptFile) continue;
        const existing = byFile.get(g.promptFile);
        if (existing) {
            if (!existing.groups.includes(g.name)) existing.groups.push(g.name);
        } else {
            byFile.set(g.promptFile, {
                domain: path.basename(g.promptFile, '.md'),
                file: g.promptFile,
                groups: [g.name],
            });
        }
    }
    return [...byFile.values()];
}

export interface CatalogKey {
    key: string;
    label: string;
    example: string;
    /**
     * Secret → saisi en écriture seule depuis l'app (jamais renvoyé en clair,
     * masqué par GET /integrations, fichier refusé par l'éditeur brut).
     */
    secret?: boolean;
}

/**
 * Pseudo-serveur « orchestrator » : clés lues par l'orchestrateur lui-même, ou
 * par plusieurs processus. Appliquées à process.env au boot (bootstrap.ts,
 * avant tout module) et à chaque sauvegarde ; les serveurs MCP en héritent
 * à leur lancement.
 */
export const ORCHESTRATOR_SERVER = 'orchestrator';

const secret = (key: string, label: string): CatalogKey => ({
    key,
    label,
    example: '',
    secret: true,
});

/**
 * Adresses d'appareils et réglages de connexion, par serveur. Les clés non
 * secrètes vivent dans data/config/integrations.json (page Intégrations du
 * Studio ; une valeur encore dans le .env y est importée au démarrage, cf.
 * `importFromEnv`). Les secrets restent dans le .env : listés pour mémoire.
 */
export const INTEGRATIONS_CATALOG: Record<string, CatalogKey[]> = {
    [ORCHESTRATOR_SERVER]: [
        {
            key: 'HUE_BRIDGE_IP',
            label: 'IP du bridge Hue',
            example: '10.0.0.42',
        },
        { key: 'NUKI_HOST', label: 'IP bridge Nuki', example: '10.0.0.7' },
        { key: 'NUKI_PORT', label: 'Port bridge Nuki', example: '8080' },
        {
            key: 'PHONE_MAC',
            label: 'MAC du téléphone (présence)',
            example: 'AA:BB:CC:DD:EE:FF',
        },
        {
            key: 'PHONE_IP',
            label: 'IP fixe du téléphone (optionnel)',
            example: '10.0.0.150',
        },
        {
            key: 'MIKROTIK_IP',
            label: 'IP du routeur MikroTik (baux DHCP)',
            example: '10.0.0.1',
        },
        { key: 'MIKROTIK_USER', label: 'Utilisateur MikroTik', example: 'yui' },
        { key: 'HOME_LAT', label: 'Latitude du domicile', example: '48.85' },
        { key: 'HOME_LNG', label: 'Longitude du domicile', example: '2.35' },
        {
            key: 'DELIVERIES_POSTAL_CODE',
            label: 'Code postal (suivi de colis)',
            example: '75001',
        },
        {
            key: 'DASHBOARD_TODO_PROJECT',
            label: 'Projet Yoji des todos du tableau de bord',
            example: 'todos/Personal',
        },
        {
            key: 'TV_CAST_INPUT',
            label: 'Entrée TV du Shield / Chromecast',
            example: 'HDMI1',
        },
        {
            key: 'TECHO_API_URL',
            label: "URL de l'API Techō (échéances des post-its)",
            example: 'http://127.0.0.1:10401/v1',
        },
        secret('TECHO_API_TOKEN', 'Jeton Techō du client yui'),
        secret(
            'LAPOSTE_API_KEY',
            'Clé La Poste Okapi (suivi Colissimo/Chronopost)',
        ),
        secret('HUE_USERNAME', 'Clé API bridge Hue'),
        secret('NUKI_TOKEN', 'Token bridge Nuki'),
        secret('MIKROTIK_PASS', 'Mot de passe MikroTik'),
    ],
    'mcp-hue': [
        { key: 'GOVEE_IP', label: 'IP lampe Govee', example: '10.0.30.199' },
        { key: 'GOVEE_NAME', label: 'Nom Govee', example: 'Govee Ambiance' },
        { key: 'GOVEE_ROOM', label: 'Pièce Govee', example: 'Salon' },
        {
            key: 'GOVEE_MODE',
            label: 'Mode Govee (light | ambiance)',
            example: 'ambiance',
        },
        {
            key: 'GOVEE_CHANNEL',
            label: 'Canal Govee (rgb | cct)',
            example: 'rgb',
        },
        {
            key: 'GOVEE_DEVICES',
            label: 'Plusieurs Govee (JSON, remplace les champs ci-dessus)',
            example: '[{"ip":"10.0.30.199","name":"Govee Ambiance"}]',
        },
    ],
    'mcp-spotify': [
        {
            key: 'SPOTIFY_DEFAULT_SPEAKER',
            label: 'Enceinte par défaut',
            example: 'WiiM Ultra-65B6',
        },
        {
            key: 'SPOTIFY_SEEDER_NAME',
            label: 'Nom Connect du seeder librespot',
            example: 'Yui Cast',
        },
        {
            key: 'BROADLINK_HOST',
            label: 'IP Broadlink (ampli)',
            example: '10.0.0.50',
        },
        secret('SPOTIFY_CLIENT_ID', 'Client ID Spotify'),
        secret('SPOTIFY_CLIENT_SECRET', 'Client secret Spotify'),
        secret('SPOTIFY_REFRESH_TOKEN', 'Refresh token Spotify'),
    ],
    'mcp-wiim': [
        { key: 'WIIM_IP', label: 'IP enceinte WiiM', example: '10.0.30.196' },
    ],
    'mcp-chromecast': [
        {
            key: 'CHROMECAST_HOST',
            label: 'IP Chromecast / Google TV',
            example: '10.0.30.188',
        },
        {
            key: 'ATV_ADB_HOST',
            label: 'Shield en ADB réseau (ip:port)',
            example: '10.0.30.190:5555',
        },
        {
            key: 'SMARTTHINGS_TV_IP',
            label: 'IP TV Samsung',
            example: '10.0.30.186',
        },
        {
            key: 'SMARTTHINGS_TV_MAC',
            label: 'MAC TV (WoL)',
            example: 'AA:BB:CC:DD:EE:FF',
        },
        { key: 'FULLY_IP', label: 'IP de Fully Kiosk', example: '10.0.30.190' },
        { key: 'FULLY_PORT', label: 'Port de Fully Kiosk', example: '2323' },
        {
            key: 'DASHBOARD_URL',
            label: 'URL du tableau de bord affiché par Fully',
            example: 'http://10.0.0.101:3000/dashboard',
        },
        secret('FULLY_PASSWORD', 'Mot de passe Fully'),
        secret('TMDB_API_KEY', 'Clé TMDB (repli plateformes streaming)'),
    ],
    'mcp-smartthings': [
        {
            key: 'SMARTTHINGS_DEVICE_ID',
            label: 'Id SmartThings de la TV',
            example: '',
        },
        secret('SMARTTHINGS_CLIENT_ID', 'Client ID SmartThings'),
        secret('SMARTTHINGS_CLIENT_SECRET', 'Client secret SmartThings'),
    ],
    'mcp-somfy': [
        { key: 'TAHOMA_HOST', label: 'IP box Tahoma', example: '10.0.0.60' },
        { key: 'TAHOMA_PORT', label: 'Port Tahoma', example: '8443' },
        secret('TAHOMA_TOKEN', 'Token Tahoma'),
    ],
    'mcp-weather': [
        { key: 'WEATHER_CITY', label: 'Ville', example: 'Paris' },
        { key: 'WEATHER_LAT', label: 'Latitude', example: '48.85' },
        { key: 'WEATHER_LON', label: 'Longitude', example: '2.35' },
    ],
    'mcp-irrigation': [
        {
            key: 'TUYA_DEVICE_IP',
            label: 'IP de la pompe Tuya',
            example: '10.0.0.70',
        },
        { key: 'TUYA_DEVICE_ID', label: 'ID de la pompe', example: '' },
        {
            key: 'TUYA_VERSION',
            label: 'Version du protocole Tuya',
            example: '3.3',
        },
        secret('TUYA_LOCAL_KEY', 'Clé locale de la pompe'),
        {
            key: 'TUYA_GATEWAY_IP',
            label: 'IP de la passerelle des vannes',
            example: '10.0.0.71',
        },
        {
            key: 'TUYA_GATEWAY_ID',
            label: 'ID de la passerelle',
            example: '',
        },
        {
            key: 'TUYA_GATEWAY_CID',
            label: 'ID de la minuterie (node_id)',
            example: '',
        },
        secret('TUYA_GATEWAY_KEY', 'Clé locale de la minuterie'),
    ],
    'mcp-yoji': [
        {
            key: 'YOJI_API_URL',
            label: "URL de l'API Yoji",
            example: 'http://localhost:3000/api/v1',
        },
        {
            key: 'YOJI_INSECURE_TLS',
            label: 'Accepter un certificat auto-signé (true)',
            example: 'false',
        },
        secret('YOJI_API_KEY', 'Clé API Yoji'),
    ],
    'mcp-calendar': [
        secret('GOOGLE_CLIENT_ID', 'Client ID Google'),
        secret('GOOGLE_REFRESH_TOKEN', 'Refresh token Google'),
    ],
    'mcp-gmail': [
        secret('GOOGLE_CLIENT_ID', 'Client ID Google'),
        secret('GOOGLE_REFRESH_TOKEN', 'Refresh token Google'),
    ],
};
