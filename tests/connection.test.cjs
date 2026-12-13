const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { ConnectionService } = require('../src/connection.cjs');
const { browserKey, BrowserError } = require('../src/contract.cjs');

const left = { id: 'A', url: 'http://localhost:7457/?screen=one', title: 'Left', [browserKey]: 'browser-1' };
const right = { id: 'B', url: 'http://localhost:7457/?screen=two', title: 'Right', active: true, [browserKey]: 'browser-1' };

async function connect(service, targetId) {
  const targets = await service.run({ action: 'list', port: 9220 });
  const { selectionKey } = targets.find((target) => target.id === targetId);
  return service.run({ action: 'connect', port: 9220, targetId, selectionKey });
}

async function afterLoss(service, page) {
  page.lose();
  const signal = AbortSignal.timeout(3000);
  while (service.status().reconnecting) await delay(1, undefined, { signal });
  return service.status();
}

class Page extends EventEmitter {
  constructor(target) {
    super();
    this.target = target;
  }
  async identity() { return { title: this.target.title, url: this.target.url }; }
  async dispose() { this.closed = true; }
  lose() {
    this.lost = true;
    this.emit('lost');
  }
}

test('an explicit URL limits selection before active preference and preserves query differences', async (t) => {
  const service = new ConnectionService({
    list: async () => [left, right],
    attach: async (_, id) => new Page([left, right].find((target) => target.id === id)),
  });
  t.after(() => service.dispose());
  const chosen = await service.run({ action: 'adopt', port: 9220, url: left.url + '#fragment' });
  assert.equal(chosen.target.id, 'A');
  await assert.rejects(service.run({ action: 'adopt', port: 9220, url: left.url.replace('localhost', '127.0.0.1') }), {
    code: 'NOT_FOUND',
  });
  assert.equal(service.status().target.id, 'A');
});

for (const replacement of ['switch', 'disconnect']) {
  test(`a late attachment is reclaimed after ${replacement}`, async (t) => {
    let unblock;
    let started;
    const pending = new Promise((resolve) => { unblock = resolve; });
    const attaching = new Promise((resolve) => { started = resolve; });
    const late = new Page(left);
    const service = new ConnectionService({
      list: async () => [left, right],
      attach: async (_, id) => {
        if (id === 'B') return new Page(right);
        started();
        return pending;
      },
    });
    t.after(() => service.dispose());
    const first = assert.rejects(connect(service, 'A'), { code: 'REVISION_CONFLICT' });
    await attaching;
    if (replacement === 'switch') await connect(service, 'B');
    else await service.run({ action: 'disconnect' });
    unblock(late);
    await first;
    assert.equal(service.status().target?.id, replacement === 'switch' ? 'B' : undefined);
    assert.equal(late.closed, true);
  });
}

for (const [reason, replacement] of [
  ['browser changed', [{ ...left, [browserKey]: 'browser-2' }]],
  ['original ID disappeared', [{ ...left, id: 'B' }]],
  ['original ID navigated and another tab has its old identity', [{ ...left, url: right.url }, { ...left, id: 'B' }]],
]) {
  test(`recovery requests a new selection when ${reason}`, async (t) => {
    let targets = [left];
    let scans = 0;
    const pages = [];
    const service = new ConnectionService({
      async list() { scans++; return targets; },
      async attach(_, id) {
        const page = new Page(targets.find((target) => target.id === id));
        pages.push(page);
        return page;
      },
    }, { recoveryDelays: [0, 0] });
    t.after(() => service.dispose());
    await connect(service, 'A');
    targets = replacement;
    scans = 0;
    const status = await afterLoss(service, pages[0]);
    assert.equal(status.state, 'failed');
    assert.match(status.error, /重新.*选择/);
    assert.equal(scans, 1);
    assert.equal(pages.length, 1);
    assert.equal(pages[0].closed, true);
  });
}

test('recovery waits through an empty directory and confirms the original tab with a changed title', async (t) => {
  let lists = [[left], [left], [], [{ ...left, title: 'Listed title' }]];
  const pages = [];
  const service = new ConnectionService({
    async list() { return lists.shift(); },
    async attach() {
      const page = new Page({ ...left, title: pages.length ? 'Updated live title' : left.title });
      pages.push(page);
      return page;
    },
  }, { recoveryDelays: [0, 0] });
  t.after(() => service.dispose());
  await connect(service, 'A');
  const status = await afterLoss(service, pages[0]);
  assert.equal(status.connected, true);
  assert.equal(status.target.id, 'A');
  assert.equal(status.target.title, 'Updated live title');
  assert.equal(pages.length, 2);
});

test('recovery stops at a live URL mismatch even when the directory still lists the expected URL', async (t) => {
  const pages = [];
  const service = new ConnectionService({
    async list() { return [left]; },
    async attach() {
      const page = new Page(pages.length ? { ...left, url: right.url } : left);
      pages.push(page);
      return page;
    },
  }, { recoveryDelays: [0, 0] });
  t.after(() => service.dispose());
  await connect(service, 'A');
  const status = await afterLoss(service, pages[0]);
  assert.equal(status.state, 'failed');
  assert.match(status.error, /重新.*选择/);
  assert.equal(pages.length, 2);
  assert.equal(pages[1].closed, true);
});

test('initial retry requests a new selection if the bridge changes browser', async (t) => {
  const first = { ...left, [browserKey]: 'before' };
  const original = { ...left, id: 'A-2', [browserKey]: 'after' };
  const unrelated = { ...first, title: 'Same URL in another tab', [browserKey]: 'after' };
  const attempts = [];
  let scanned = false;
  const service = new ConnectionService({
    async list() {
      if (scanned) return [unrelated, original];
      scanned = true;
      return [first];
    },
    async attach(port, id, signal, endpoint) {
      attempts.push({ id, endpoint });
      if (endpoint === 'before') throw new BrowserError('TRANSPORT_ERROR', 'Browser changed');
      return new Page(id === original.id ? original : unrelated);
    },
  }, { retryDelays: [0, 0] });
  t.after(() => service.dispose());
  await assert.rejects(service.run({ action: 'adopt', port: 9220 }), { code: 'TARGET_CHANGED' });
  assert.deepEqual(attempts, [{ id: 'A', endpoint: 'before' }]);
  assert.equal(service.status().state, 'failed');
});
