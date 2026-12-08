// Adresses de l'orchestrateur, dérivées du câblage du .env (HOST, ORCHESTRATOR_PORT) :
// les serveurs MCP en ont besoin pour les médias, sonneries et chimes. Plus de
// variables d'URL à tenir à jour à la main (RINGTONE_BASE_URL, CHIME_ENDPOINT…).
type Env = Record<string, string | undefined>;

/** Port HTTP de l'orchestrateur : ORCHESTRATOR_PORT, sinon PORT, sinon 4000. */
export function orchestratorPort(env: Env = process.env): string {
    return env.ORCHESTRATOR_PORT || env.PORT || '4000';
}

/** URL vue du réseau local (enceintes, TV) : IP LAN `HOST`. */
export function orchestratorLanUrl(env: Env = process.env): string {
    return `http://${env.HOST || 'localhost'}:${orchestratorPort(env)}`;
}

/** URL pour un processus de la même machine. */
export function orchestratorLocalUrl(env: Env = process.env): string {
    return `http://localhost:${orchestratorPort(env)}`;
}
