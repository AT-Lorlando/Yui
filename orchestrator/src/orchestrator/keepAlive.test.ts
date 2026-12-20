// Un serveur MCP marqué keepAlive est relancé s'il tombe ; ses outils sont relus à la demande.
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-keepalive-'));
process.env.YUI_DATA_DIR = tmp;

import { Orchestrator } from './index';
import { buildServerConfigs } from './serverConfigs';

const desc = path.join(tmp, 'description');
const script = path.join(tmp, 'server.js');
const sdk = (f: string) =>
    JSON.stringify(
        path.resolve('node_modules/@modelcontextprotocol/sdk/dist/cjs', f),
    );
fs.writeFileSync(desc, 'avant');
fs.writeFileSync(
    script,
    `const { Server } = require(${sdk('server/index.js')});
const { StdioServerTransport } = require(${sdk('server/stdio.js')});
const t = require(${sdk('types.js')});
const s = new Server({ name: 't', version: '1' }, { capabilities: { tools: {} } });
s.setRequestHandler(t.ListToolsRequestSchema, async () => ({ tools: ['ping', 'die'].map((name) => ({ name, description: require('fs').readFileSync(${JSON.stringify(
        desc,
    )}, 'utf8'), inputSchema: { type: 'object' } })) }));
s.setRequestHandler(t.CallToolRequestSchema, async (r) => { if (r.params.name === 'die') process.exit(1); return { content: [{ type: 'text', text: 'pid ' + process.pid }] }; });
s.connect(new StdioServerTransport());`,
);

async function until(ok: () => Promise<boolean>): Promise<boolean> {
    const end = Date.now() + 8000;
    while (Date.now() < end) {
        if (await ok()) return true;
        await new Promise((r) => setTimeout(r, 50));
    }
    return false;
}

async function run() {
    assert.deepStrictEqual(
        buildServerConfigs()
            .filter((s: any) => s.keepAlive)
            .map((s) => s.name),
        ['mcp-irrigation'],
    );

    const config = {
        name: 't',
        command: 'node',
        args: [script],
        keepAlive: true,
    };
    const o = new Orchestrator([config]) as any;
    o.respawnMs = 50;
    await o.connectServer(config);
    const pid = async () =>
        (await o.callToolWithStatus('ping').catch(() => null))?.result;
    const first = await pid();
    assert.match(first, /^pid \d+$/);

    // l'assistant voit les descriptions à jour
    fs.writeFileSync(desc, 'après');
    await o.refreshTools('t');
    assert.deepStrictEqual(
        o.collectedTools.map((c: any) => [c.tool.name, c.tool.description]),
        [
            ['ping', 'après'],
            ['die', 'après'],
        ],
    );

    // tombé : relancé tout seul, sans outil en double
    await o.callToolWithStatus('die').catch(() => undefined);
    assert.ok(
        await until(async () => {
            const p = await pid();
            return /^pid \d+$/.test(p) && p !== first;
        }),
        'le serveur est resté arrêté',
    );
    assert.strictEqual(o.collectedTools.length, 2);

    // arrêt voulu : il reste arrêté
    await o.shutdown();
    await new Promise((r) => setTimeout(r, 400));
    assert.strictEqual(o.clients.size, 0);
}

run()
    .then(() => {
        console.log('keepAlive : OK');
        process.exit(0);
    })
    .catch((e) => {
        console.error(e);
        process.exit(1);
    })
    .finally(() => fs.rmSync(tmp, { recursive: true, force: true }));
