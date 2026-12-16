import assert from 'assert';
import { GmailClient } from './GmailClient';

/** Gmail : noms uniques sans tenir compte de la casse, comme l'API réelle. */
function fakeApi(labels: { id: string; name: string }[]) {
    const created: string[] = [];
    const modified: any[] = [];
    return {
        created,
        modified,
        users: {
            labels: {
                list: async () => ({ data: { labels } }),
                create: async (p: any) => {
                    const name = p.requestBody.name as string;
                    if (
                        labels.some(
                            (l) => l.name.toLowerCase() === name.toLowerCase(),
                        )
                    )
                        throw new Error('Label name exists or conflicts');
                    created.push(name);
                    const l = { id: `new-${created.length}`, name };
                    labels.push(l);
                    return { data: l };
                },
            },
            messages: {
                modify: async (p: any) => {
                    modified.push(p.requestBody);
                    return {};
                },
            },
        },
    };
}

async function run(): Promise<void> {
    // Même libellé à la casse près : on le réutilise.
    const api = fakeApi([{ id: 'L1', name: 'Yui/Boites/SNCF Connect' }]);
    const c = new GmailClient({} as any, api as any);
    await c.modifyLabels('m1', {
        add: ['Yui/Boites/Sncf Connect'],
        archive: true,
    });
    assert.deepStrictEqual(api.created, []);
    assert.deepStrictEqual(api.modified, [
        { addLabelIds: ['L1'], removeLabelIds: ['INBOX'] },
    ]);

    // Un nom vraiment nouveau est toujours créé, tel quel, une seule fois.
    await c.modifyLabels('m2', { add: ['Yui/Boites/Amazon'] });
    await c.modifyLabels('m3', { add: ['Yui/Boites/Amazon'] });
    assert.deepStrictEqual(api.created, ['Yui/Boites/Amazon']);
    console.log('All ensureLabel tests passed');
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});
