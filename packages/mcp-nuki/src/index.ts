import dotenv from 'dotenv';
dotenv.config({ path: '.env' });

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
    ListToolsRequestSchema,
    CallToolRequestSchema,
    ErrorCode,
    McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { EntityStore } from '@yui/shared';
import type { DoorEntity } from '@yui/shared';
import NukiController from './NukiController';
import { buildNukiTools } from './tools';
import { createDoorReader } from './discovery';
import Logger from './logger';

const nuki = new NukiController();
let NUKI_TOOLS = buildNukiTools();
const store = new EntityStore<DoorEntity>('mcp-nuki');
const doorReader = createDoorReader(nuki, store);

/** Attente maximale du bridge au démarrage : l'orchestrateur lance les serveurs
 *  MCP un par un, un bridge éteint ne doit ni le retarder ni tuer celui-ci. */
const STARTUP_WAIT_MS = 4_000;

const server = new Server(
    { name: 'mcp-nuki', version: '1.0.0' },
    { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: NUKI_TOOLS };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    try {
        switch (name) {
            case 'lock_door': {
                const msg = await nuki.lockFirst();
                const door = store.getAll()[0];
                if (door) store.updateState(door.id, { stateName: 'locked' });
                return { content: [{ type: 'text', text: msg }] };
            }

            case 'unlock_door': {
                const msg = await nuki.unlockFirst();
                const door = store.getAll()[0];
                if (door) store.updateState(door.id, { stateName: 'unlocked' });
                return { content: [{ type: 'text', text: msg }] };
            }

            case 'list_doors': {
                const doors = await doorReader.read();
                return {
                    content: [
                        { type: 'text', text: JSON.stringify(doors, null, 2) },
                    ],
                };
            }

            case 'refresh_doors': {
                const doors = await doorReader.read({ force: true });
                return {
                    content: [
                        {
                            type: 'text',
                            text: `Doors refreshed. ${doors.length} doors discovered.`,
                        },
                    ],
                };
            }

            default:
                throw new McpError(
                    ErrorCode.MethodNotFound,
                    `Unknown tool: ${name}`,
                );
        }
    } catch (error) {
        if (error instanceof McpError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        Logger.error(`Tool ${name} failed: ${message}`);
        return {
            content: [{ type: 'text', text: `Error: ${message}` }],
            isError: true,
        };
    }
});

async function main() {
    Logger.info('Starting Nuki MCP server...');

    const discovery = doorReader.read().catch(() => [] as DoorEntity[]);
    const doors = await Promise.race([
        discovery,
        new Promise<DoorEntity[]>((r) =>
            setTimeout(() => r([]), STARTUP_WAIT_MS),
        ),
    ]);
    NUKI_TOOLS = buildNukiTools(doors[0]?.name);
    Logger.info(
        doors.length
            ? `Porte : ${doors[0]!.name}`
            : 'Aucune porte lue pour l’instant, nouvel essai à chaque lecture',
    );

    const transport = new StdioServerTransport();
    await server.connect(transport);
    Logger.info('mcp-nuki server running on stdio');
}

main().catch((err) => {
    Logger.error('fatal error', err);
    process.exit(1);
});
