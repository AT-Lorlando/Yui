// orchestrator/src/orchestrator/configCatalog.test.ts
import assert from 'assert';
import { expectedDomains, INTEGRATIONS_CATALOG } from './configCatalog';

function run(): void {
    // ── expectedDomains: distinct prompt files, groups merged ─────────────────
    const domains = expectedDomains();
    const byDomain = Object.fromEntries(domains.map((d) => [d.domain, d]));

    // domotique.md is the target of both 'domotique' and 'domotique-jardin'
    assert.ok(byDomain.domotique, 'domotique domain expected');
    assert.strictEqual(byDomain.domotique.file, 'domotique.md');
    assert.ok(
        byDomain.domotique.groups.includes('domotique') &&
            byDomain.domotique.groups.includes('domotique-jardin'),
        'domotique should list both triggering groups',
    );

    // connaissance.md is the target of 'connaissance' and 'recherche'
    assert.ok(byDomain.connaissance.groups.includes('recherche'));

    // each file appears once (deduped)
    const files = domains.map((d) => d.file);
    assert.strictEqual(new Set(files).size, files.length, 'files deduped');

    // the four canonical domain files are present
    for (const f of [
        'domotique.md',
        'prevoyance.md',
        'secretariat.md',
        'connaissance.md',
    ]) {
        assert.ok(files.includes(f), `${f} expected`);
    }

    // ── integrations catalog: shape + secret flagging ─────────────────────────
    const where = (key: string) =>
        Object.entries(INTEGRATIONS_CATALOG)
            .filter(([, keys]) => keys.some((k) => k.key === key))
            .map(([server]) => server);

    // Une clé lue par l'orchestrateur (ou par plusieurs processus) vit sous
    // « orchestrator » : appliquée à process.env au boot, héritée par les MCP.
    for (const key of [
        'HUE_BRIDGE_IP',
        'NUKI_HOST',
        'NUKI_PORT',
        'PHONE_MAC',
        'PHONE_IP',
        'MIKROTIK_IP',
        'HOME_LAT',
        'HOME_LNG',
        'DELIVERIES_POSTAL_CODE',
        'TV_CAST_INPUT',
    ])
        assert.deepStrictEqual(where(key), ['orchestrator'], key);
    const bridge = INTEGRATIONS_CATALOG.orchestrator.find(
        (k) => k.key === 'HUE_BRIDGE_IP',
    );
    assert.ok(bridge && bridge.example && bridge.secret !== true);

    // Adresses d'appareils lues par un seul serveur MCP
    assert.deepStrictEqual(where('WIIM_IP'), ['mcp-wiim']);
    assert.deepStrictEqual(where('ATV_ADB_HOST'), ['mcp-chromecast']);
    assert.deepStrictEqual(where('SPOTIFY_SEEDER_NAME'), ['mcp-spotify']);
    // L'ancien nom, que le code ne lit pas
    assert.deepStrictEqual(where('SPOTIFY_SEEDER_DEVICE'), []);

    // Hors secrets partagés (Google), une clé n'apparaît qu'une fois
    const nonSecret = Object.values(INTEGRATIONS_CATALOG)
        .flat()
        .filter((k) => !k.secret)
        .map((k) => k.key);
    assert.strictEqual(new Set(nonSecret).size, nonSecret.length, 'doublon');

    const nuki = INTEGRATIONS_CATALOG.orchestrator;
    const token = nuki.find((k) => k.key === 'NUKI_TOKEN');
    assert.ok(
        token && token.secret === true,
        'NUKI_TOKEN must be flagged secret',
    );

    console.log('All configCatalog tests passed');
}

run();
