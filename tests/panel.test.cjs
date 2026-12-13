const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const { setImmediate: settle } = require('node:timers/promises');

class Element extends EventTarget {
  value = '';
  textContent = '';
  disabled = false;
  dataset = {};
  options = [];
  replaceChildren(...children) { this.options = children; this.value = children[0]?.value ?? ''; }
  add(item) { this.options.push(item); }
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function loadPanel(request) {
  const directory = join(__dirname, '..', 'panels', 'browser');
  const timers = new Map();
  let interval = 0;
  const context = {
    __dirname: directory, require, module: { exports: {} }, AbortController,
    Option: class { constructor(text, value) { this.textContent = text; this.value = value; } },
    setInterval(handler) { timers.set(++interval, handler); return interval; },
    clearInterval(id) { timers.delete(id); },
    Editor: { Panel: { define: (config) => config }, Message: { request } },
  };
  runInNewContext(readFileSync(join(directory, 'index.js'), 'utf8'), context);
  const panel = context.module.exports;
  const elements = Object.fromEntries(Object.keys(panel.$).map((key) => [key, new Element()]));
  elements.port.value = '9220';
  return { panel, elements, view: { $: elements }, timers };
}

test('a delayed panel poll cannot overwrite a completed connection and close removes polling and listeners', async () => {
  const calls = [];
  const connection = deferred();
  const staleInfo = deferred();
  let delayedPoll = false;
  const ready = { state: 'disconnected', connected: false, revision: 0 };
  const target = { id: 'A', url: 'http://localhost:7457/', title: 'Test page' };
  const ok = (data) => ({ ok: true, data });
  async function request(_, message, input) {
    calls.push({ message, input });
    switch (message) {
      case 'service-info': return delayedPoll ? staleInfo.promise : ok({ state: 'ready', url: 'http://127.0.0.1:8765/mcp' });
      case 'bridge-status': return ok({ relayAvailable: true, extensionConnected: true, discoveryAvailable: true });
      case 'connect-browser':
        if (input.action === 'adopt') return connection.promise;
        return ok(delayedPoll ? { state: 'connecting', connected: false, revision: 1 } : ready);
    }
    throw new Error('Unhandled IPC request');
  }
  const { panel, elements, view, timers } = loadPanel(request);
  elements.url.value = target.url;
  panel.ready.call(view);
  await settle();
  assert.equal(elements.state.textContent, '未连接');
  assert.equal(timers.size, 1);
  elements.adopt.dispatchEvent(new Event('click'));
  delayedPoll = true;
  const poll = [...timers.values()][0]();
  connection.resolve(ok({ state: 'connected', connected: true, revision: 1, target, port: 9220 }));
  await settle();
  assert.equal(elements.state.textContent, '已连接');
  staleInfo.resolve(ok({ state: 'ready' }));
  await poll;
  assert.equal(elements.state.textContent, '已连接');
  assert.equal(elements.targetTitle.textContent, 'Test page');
  panel.close.call(view);
  assert.equal(timers.size, 0);
  const seen = calls.length;
  elements.adopt.dispatchEvent(new Event('click'));
  assert.equal(calls.length, seen);
  delayedPoll = false;
  panel.ready.call(view);
  await settle();
  assert.equal(timers.size, 1);
  panel.close.call(view);
});

test('panel drops a stale selection and requires the user to select the new scan result', async (t) => {
  const target = { id: '42', title: 'Preview', url: 'http://localhost:7456/' };
  let selectionKey = 'first-browser';
  let status = { state: 'disconnected', revision: 0 };
  const connecting = [];
  const { panel, elements, view, timers } = loadPanel(async (_, message, input) => {
    if (message === 'list-browser-targets') return { ok: true, data: [{ ...target, selectionKey }] };
    if (input?.action === 'connect') {
      connecting.push(input.selectionKey);
      return { ok: false, error: { code: 'TARGET_CHANGED', message: '请重新扫描并选择页签' } };
    }
    return { ok: true, data: status };
  });
  panel.ready.call(view);
  t.after(() => panel.close.call(view));
  const scan = async () => { elements.scan.dispatchEvent(new Event('click')); await settle(); };
  const select = () => { elements.targets.value = '42'; elements.targets.dispatchEvent(new Event('change')); };
  await scan();
  select();
  await scan();
  assert.equal(elements.targets.value, '42');
  status = { state: 'connected', connected: true, revision: 1, port: 9220, target, selectionKey: 'first-browser' };
  await [...timers.values()][0]();
  assert.match(elements.targets.options[1].textContent, /^已连接/);
  status = { ...status, revision: 2, selectionKey: 'second-browser' };
  await [...timers.values()][0]();
  assert.doesNotMatch(elements.targets.options[1].textContent, /^已连接/);
  selectionKey = 'second-browser';
  await scan();
  assert.equal(elements.targets.value, '');
  assert.equal(elements.connect.disabled, true);
  select();
  elements.connect.dispatchEvent(new Event('click'));
  await settle();
  assert.deepEqual(connecting, ['second-browser']);
  assert.equal(elements.message.textContent, '请重新扫描并选择页签');
  assert.equal(elements.targets.value, '');
  assert.equal(elements.connect.disabled, true);
});
