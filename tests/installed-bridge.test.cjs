const { once } = require('node:events');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { WebSocket } = require('ws');
const { ConnectionService } = require('../src/connection.cjs');
const { InstalledBridgeAdapter, LegacyRelay } = require('../src/installed-bridge.cjs');
const { BrowserError, browserKey } = require('../src/contract.cjs');

const ORIGIN = 'chrome-extension://nebfobgfljofcokgognlfkbnfmmdaccm';
const tabs = [
  { id: 1, title: 'Creator Preview', url: 'http://localhost:7456/' },
  { id: 2, title: 'Other test page', url: 'http://localhost:7457/' },
  { id: 3, title: 'Internal page', url: 'chrome://settings/' },
];

test('the installed 2.4 bridge can list and select tabs via a read-only loopback channel', async (t) => {
  const relay = new LegacyRelay(0);
  let tunnelReady = false;
  let discoveryAvailable = true;
  const adapter = new InstalledBridgeAdapter({
    async health() { return { extensionConnected: tunnelReady, relayAvailable: true, discoveryAvailable }; },
    async list() {
      if (tunnelReady) return [{
        id: '1', url: tabs[0].url, title: 'Different tab with the same URL', [browserKey]: 'tunnel-browser',
      }];
      throw new BrowserError('TRANSPORT_ERROR', 'Default port occupied by a different server');
    },
    async dispose() {},
  }, { legacy: relay, inspect: async () => ({ known: true, legacyVersion: '2.4.0' }) });
  const service = new ConnectionService(adapter);
  t.after(() => service.dispose());
  assert.equal((await service.bridgeStatus(9220)).relayAvailable, true);
  const port = relay.server.address().port;
  const address = `127.0.0.1:${port}`;
  const untrusted = new WebSocket('ws://' + address, { origin: 'https://untrusted.example' });
  await assert.rejects(once(untrusted, 'open'), /403/);
  assert.equal((await fetch('http://' + address, { method: 'HEAD' })).status, 204);

  const peer = new WebSocket('ws://' + address, { origin: ORIGIN });
  const commands = [];
  let tabsBeforeRouteChange;
  peer.on('message', (raw) => {
    const message = JSON.parse(raw);
    commands.push(message.code);
    if (tabsBeforeRouteChange !== undefined && --tabsBeforeRouteChange === 0) tunnelReady = true;
    peer.send(JSON.stringify({ type: 'result', id: message.id, result: { ok: true, data: tabs } }));
  });
  await once(peer, 'open');
  peer.send(JSON.stringify({ type: 'ext_ready', tabs }));
  for (let attempt = 0; !relay.readyBrowsers().length && attempt < 20; attempt++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal((await service.bridgeStatus(9220)).extensionConnected, true);
  const listed = await service.run({ action: 'list', port: 9220 });
  const [first, second] = listed;
  assert.deepEqual(listed.map(({ url }) => url), [tabs[0].url, tabs[1].url]);
  const select = (target, port = 9220) => service.run({
    action: 'connect', port, targetId: target.id, selectionKey: target.selectionKey, url: target.url, title: target.title,
  });
  assert.equal((await select(first)).transport, 'chrome-tab-metadata');
  assert.equal((await service.pageStatus()).target.url, tabs[0].url);
  assert.equal((await select(second)).target.url, tabs[1].url);
  assert.equal((await service.run({ action: 'disconnect' })).connected, false);
  assert.ok(commands.length > 0);
  assert.deepEqual(commands, commands.map(() => ({ cmd: 'tabs' })));
  assert.deepEqual((await service.run({ action: 'list', port: 9220 })).map(({ id }) => id), [first.id, second.id]);

  tabsBeforeRouteChange = 2;
  await assert.rejects(select(first), { code: 'TARGET_CHANGED' });
  assert.equal(service.status().connected, false);
  tunnelReady = true;
  assert.equal((await service.run({ action: 'list', port: 9220 }))[0].id, '1');
  await assert.rejects(select(first), { code: 'TARGET_CHANGED' });
  assert.deepEqual((await service.run({ action: 'list', port: 18765 })).map(({ id }) => id), [first.id, second.id]);
  await assert.rejects(select(first, 18765), { code: 'TARGET_CHANGED' });
  discoveryAvailable = false;
  assert.equal((await service.bridgeStatus(9220)).mode, 'metadata');
  assert.equal((await service.run({ action: 'list', port: 9220 }))[0].id, first.id);
});
