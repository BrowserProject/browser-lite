import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { registerServiceWorker } from '../dist/service-worker.js';

for (const end of ['timeout', 'destroy', 'claim']) {
  test(`service worker releases the controller listener on ${end}`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const worker = new EventTarget();
    const registration = {};
    const lifetime = new AbortController();
    const warnings = [];
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: worker });
    t.after(() => {
      delete navigator.serviceWorker;
    });
    const result = registerServiceWorker(
      { registration },
      (code) => warnings.push(code),
      lifetime.signal,
    );
    assert.equal(getEventListeners(worker, 'controllerchange').length, 1);
    if (end === 'destroy') lifetime.abort();
    if (end === 'claim') {
      worker.controller = {};
      worker.dispatchEvent(new Event('controllerchange'));
    }
    t.mock.timers.tick(3000);
    assert.equal(await result, end === 'destroy' ? null : registration);
    assert.deepEqual(warnings, end === 'timeout' ? ['sw-missing'] : []);
    assert.equal(getEventListeners(worker, 'controllerchange').length, 0);
    assert.equal(getEventListeners(lifetime.signal, 'abort').length, 0);
  });
}
