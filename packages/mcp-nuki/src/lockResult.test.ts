import assert from 'assert';
import { checkLockAction } from './lockResult';

function run() {
    // Le bridge répond 200 même quand la serrure n'a rien fait : seul `success` compte.
    assert.doesNotThrow(() => checkLockAction({ success: true }));
    assert.doesNotThrow(() =>
        checkLockAction({ success: true, batteryCritical: false }),
    );
    assert.throws(() => checkLockAction({ success: false }), /n'a pas exécuté/);
    assert.throws(() => checkLockAction({}), /n'a pas exécuté/);
    assert.throws(() => checkLockAction(null), /n'a pas exécuté/);
    assert.throws(() => checkLockAction('ok'), /n'a pas exécuté/);
    // Pile faible signalée dans l'erreur : utile pour comprendre l'échec.
    assert.throws(
        () => checkLockAction({ success: false, batteryCritical: true }),
        /pile/,
    );
    console.log('lockResult: ok');
}

run();
