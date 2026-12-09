import test from 'node:test';
import assert from 'node:assert/strict';
import { createRepeatGuard } from '../workspace-core.mjs';

test('repeat guard flags repeated identical requests but resets after its time window', () => {
  const guard = createRepeatGuard(1_000, 10);
  assert.equal(guard('same-read', 100), 1);
  assert.equal(guard('same-read', 200), 2);
  assert.equal(guard('same-read', 300), 3);
  assert.equal(guard('different-read', 310), 1);
  assert.equal(guard('same-read', 2_000), 1);
});
