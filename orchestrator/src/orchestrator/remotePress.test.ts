import assert from 'assert';
import { createPressTracker, pressFromButtonEvent } from './remotePress';

// Seuls le contact et l'appui long comptent : relâchement et répétition ne
// doivent pas faire clignoter la touche une deuxième fois.
assert.strictEqual(pressFromButtonEvent('initial_press'), 'press');
assert.strictEqual(pressFromButtonEvent('long_press'), 'long');
assert.strictEqual(pressFromButtonEvent('repeat'), null);
assert.strictEqual(pressFromButtonEvent('short_release'), null);
assert.strictEqual(pressFromButtonEvent('long_release'), null);

let now = 1_000;
const tracker = createPressTracker(() => now);
assert.strictEqual(tracker.last(), null);

tracker.record('Dimmer 1', 4, 'press');
now += 250;
assert.deepStrictEqual(tracker.last(), {
    seq: 1,
    device: 'Dimmer 1',
    control: 4,
    kind: 'press',
    ageMs: 250,
});

// Deux appuis sur la même touche restent distincts pour l'app.
tracker.record('Dimmer 1', 4, 'press');
assert.strictEqual(tracker.last()!.seq, 2);

tracker.record('Tap dial', 'dial', 'turn');
assert.strictEqual(tracker.last()!.control, 'dial');

console.log('remotePress.test.ts ok');
