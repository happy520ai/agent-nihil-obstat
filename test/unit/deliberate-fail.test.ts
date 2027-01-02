import assert from 'node:assert/strict';
import test from 'node:test';
const broken: number = 'intentional-ruleset-check';
test('deliberate failure', () => { assert.equal(broken, 1); });

