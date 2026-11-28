import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calculate } from '../public/calculator.js';

test('scientific calculator supports precedence, scientific notation and percent', () => {
  assert.equal(calculate('00+2×(3+4)'), 14);
  assert.equal(calculate('2^3^2'), 512);
  assert.equal(calculate('−2^2'), -4);
  assert.equal(calculate('2^−3'), 0.125);
  assert.equal(calculate('1e-7×2'), 2e-7);
  assert.equal(calculate('20%×80'), 16);
  assert.equal(calculate('π÷2'), 1.57079632679);
  for (const bad of ['1÷0', '1+alert(1)', '2(3)', '(1+2', '1..2', '']) {
    assert.throws(() => calculate(bad));
  }
});
