// Ce qu'on dit à Yui et ce qu'elle répond sont personnels (« En ce moment » est
// dans chaque réponse) : le journal ne garde que des longueurs et des durées.
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.YUI_DATA_DIR = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yui-order-logs-'),
);

const { default: Logger } = require('../logger') as typeof import('../logger');
const router = require('./llmRouter');
const { Orchestrator } = require('./index') as typeof import('./index');

const ORDER = 'Prépare le devis du projet Boréal';
const ANSWER = 'La mission Alpha commence mardi, le devis est à envoyer avant.';

const logged: string[] = [];
for (const level of ['debug', 'info', 'warn', 'error'] as const)
    (Logger as any)[level] = (...a: unknown[]) => {
        logged.push(a.map(String).join(' '));
        return Logger;
    };

router.resolveLlm = async () => ({
    profile: 'faux',
    model: 'faux',
    contextTokens: 65_536,
    extraBody: {},
    client: {
        chat: {
            completions: {
                create: async (req: { stream?: boolean }) => {
                    if (!req.stream)
                        return {
                            choices: [
                                {
                                    finish_reason: 'stop',
                                    message: { content: ANSWER },
                                },
                            ],
                        };
                    return (async function* () {
                        for (const content of ANSWER.split(/(?= )/))
                            yield { choices: [{ delta: { content } }] };
                    })();
                },
            },
        },
    },
});

async function run(): Promise<void> {
    const yui = new Orchestrator([]);
    assert.strictEqual(await yui.processOrder(ORDER), ANSWER);
    let streamed = '';
    for await (const part of yui.processOrderStream(ORDER))
        if (typeof part === 'string') streamed += part;
    assert.strictEqual(streamed, ANSWER);

    const text = logged.join('\n');
    for (const word of ['devis', 'Boréal', 'Alpha', 'mardi'])
        assert.ok(
            !text.includes(word),
            `« ${word} » dans le journal :\n${text}`,
        );
    assert.strictEqual(
        logged.filter((l) => l === `[Response] ${ANSWER.length} chars`).length,
        2,
        text,
    );
    assert.match(
        text,
        /\[timing\] route=\d+ms turn1=\d+ms\(final\) total=\d+ms/,
    );
}

run()
    .then(() => {
        console.log('orderLogs.test.ts ok');
        process.exit(0);
    })
    .catch((e) => {
        console.error(e);
        process.exit(1);
    });
