import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Répertoire vide : aucun fichier de prompt du dépôt n'entre dans le test.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yui-prompt-'));
process.env.YUI_DATA_DIR = path.join(tmp, 'data');
process.chdir(tmp);

const { buildSystemPrompt } =
    require('./systemPrompt') as typeof import('./systemPrompt');
const { saveNow } = require('./now/store') as typeof import('./now/store');

const empty = { alwaysMemory: '', onDemandNamespaces: '', storySummaries: '' };

function run(): void {
    assert.doesNotMatch(buildSystemPrompt(empty), /En ce moment/);

    saveNow({ title: 'Mission Alpha', note: 'démarre en janvier' });
    const sections = buildSystemPrompt({
        ...empty,
        alwaysMemory: 'x',
    }).split('\n\n---\n\n');
    const titles = sections.map((s) => s.split('\n')[0]);
    assert.deepStrictEqual(titles, [
        '## Contexte actuel',
        '## En ce moment',
        '## Mémoire',
    ]);
    assert.match(sections[1], /- Mission Alpha : démarre en janvier$/);

    process.chdir(os.tmpdir());
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('systemPrompt.test.ts ok');
}
run();
