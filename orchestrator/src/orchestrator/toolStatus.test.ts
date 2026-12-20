// callToolWithStatus : l'échec d'un appel ne doit pas déteindre sur un autre en cours.
import assert from 'assert';
import { Orchestrator } from './index';

async function run() {
    const o = new Orchestrator([]) as any;
    const tool = (name: string, ms: number, isError: boolean) => ({
        serverName: 'test',
        tool: { name, description: '', inputSchema: {} },
        client: {
            callTool: async () => {
                await new Promise((r) => setTimeout(r, ms));
                return { isError, content: [{ type: 'text', text: name }] };
            },
        },
    });
    o.collectedTools = [tool('ok_lent', 30, false), tool('echec', 5, true)];
    const [ok, ko] = await Promise.all([
        o.callToolWithStatus('ok_lent'),
        o.callToolWithStatus('echec'),
    ]);
    assert.deepStrictEqual(ok, { result: 'ok_lent', isError: false });
    assert.deepStrictEqual(ko, { result: 'echec', isError: true });
}

run()
    .then(() => {
        console.log('callToolWithStatus : OK');
        process.exit(0);
    })
    .catch((e) => {
        console.error(e);
        process.exit(1);
    });
