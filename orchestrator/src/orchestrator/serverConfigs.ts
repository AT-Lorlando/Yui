import * as path from 'path';
import type { McpServerConfig } from './types';
import { applyIntegrations, loadIntegrations } from './integrations';

/**
 * Builds the list of MCP server configurations.
 * In production (compiled .js) uses pre-built packages to avoid ts-node overhead.
 * In dev (ts-node) runs source directly so changes are picked up immediately.
 */
export function buildServerConfigs(): McpServerConfig[] {
    const cwd = process.cwd();
    const root =
        path.basename(cwd) === 'dashboard' ? path.resolve(cwd, '..') : cwd;
    // MCP servers always run compiled JS — ts-node overhead (~1.5 Go/process) is not acceptable
    // Run `npm run build:packages` once before starting the orchestrator in dev mode
    const mcp = (pkg: string): McpServerConfig => ({
        name: pkg,
        command: 'node',
        args: [path.join(root, `packages/${pkg}/dist/index.js`)],
    });

    const servers: McpServerConfig[] = [
        mcp('mcp-hue'),
        mcp('mcp-nuki'),
        mcp('mcp-somfy'),
        mcp('mcp-spotify'),
        mcp('mcp-wiim'),
        mcp('mcp-chromecast'),
        mcp('mcp-smartthings'),
        mcp('mcp-timer'),
        mcp('mcp-calendar'),
        mcp('mcp-weather'),
        mcp('mcp-yoji'),
        mcp('mcp-gmail'),
        // mcp('mcp-browser'), // Phase 2
        {
            name: 'mcp-search',
            command: 'npx',
            args: ['-y', 'tavily-mcp@latest'],
        },
        // Lui seul arrête la pompe : il doit revenir s'il tombe.
        { ...mcp('mcp-irrigation'), keepAlive: true },
    ];

    // Inject per-server env overrides from data/integrations.json (family B).
    return applyIntegrations(servers, loadIntegrations());
}
