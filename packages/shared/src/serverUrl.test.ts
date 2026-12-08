import assert from 'assert';
import {
    orchestratorLanUrl,
    orchestratorLocalUrl,
    orchestratorPort,
} from './serverUrl';

// Port : ORCHESTRATOR_PORT d'abord (prod 10001), PORT en repli, 4000 sinon
assert.strictEqual(
    orchestratorPort({ ORCHESTRATOR_PORT: '10001', PORT: '9' }),
    '10001',
);
assert.strictEqual(orchestratorPort({ PORT: '4100' }), '4100');
assert.strictEqual(orchestratorPort({}), '4000');
assert.strictEqual(orchestratorPort({ ORCHESTRATOR_PORT: '' }), '4000');

// Vue du réseau (enceintes, TV) : HOST, jamais « undefined »
assert.strictEqual(
    orchestratorLanUrl({ HOST: '10.0.0.101', ORCHESTRATOR_PORT: '10001' }),
    'http://10.0.0.101:10001',
);
assert.strictEqual(orchestratorLanUrl({}), 'http://localhost:4000');

// Même machine
assert.strictEqual(
    orchestratorLocalUrl({ HOST: '10.0.0.101', ORCHESTRATOR_PORT: '10001' }),
    'http://localhost:10001',
);

console.log('serverUrl tests OK');
