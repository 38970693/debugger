const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { BridgeAdapter } = require('../src/bridge.cjs');
const { ConnectionService } = require('../src/connection.cjs');
const { isWebUrl, normalizedUrl } = require('../src/contract.cjs');

async function observeReply({ browser, sessionId }, command, run) {
  const send = browser.send;
  let receipt;
  browser.send = async function (method, params, options) {
    const reply = await send.call(this, method, params, options);
    if (method === command && (options?.sessionId ?? params?.sessionId) === sessionId) receipt = { reply };
    return reply;
  };
  try {
    const value = await run();
    assert.ok(receipt, `未收到页签会话的 ${command} 成功回执`);
    return { value, reply: receipt.reply };
  } finally {
    browser.send = send;
  }
}

async function verifyRecovery(service, expected) {
  const before = service.status();
  const original = service.active.page;
  // This service belongs to the script. Close its CDP socket without detaching or closing either Chrome tab.
  await original.browser.close();

  const deadline = performance.now() + 45_000;
  let status = service.status();
  while (status.reconnecting && performance.now() < deadline) {
    await delay(100);
    status = service.status();
  }
  assert.equal(status.connected, true, `调试连接恢复失败：${status.error ?? status.state}`);
  const recovered = service.active.page;
  assert.notEqual(recovered.browser, original.browser, '恢复后须使用新的 WebSocket');
  assert.notEqual(recovered.sessionId, original.sessionId, '恢复后须使用新的页签会话');
  const { value: page, reply } = await observeReply(recovered, 'Runtime.evaluate', () => service.pageStatus());
  const live = reply?.result?.value;
  assert.ok(live && typeof live.title === 'string', '恢复后须取得页面身份回执');
  assert.equal(page.target.url, live.url, '恢复后的 URL 须来自页面回执');
  assert.equal(page.target.title, live.title.slice(0, 1000), '恢复后的标题须来自页面回执');
  assert.ok(page.revision > before.revision, '连接代次须在 socket 丢失后推进');
  assert.equal(page.target.id, expected.target.id, '恢复后须保留原页签 ID');
  assert.equal(normalizedUrl(page.target.url), normalizedUrl(expected.target.url), '恢复后须回读原页签 URL');
  assert.equal(page.transport, expected.transport, '恢复后须保留原连接通道');
  return { targetId: page.target.id, transport: page.transport };
}

async function main() {
  const [first, second, portText = '9220', relayPortText = '9221'] = process.argv.slice(2);
  const port = Number(portText);
  const relayPort = Number(relayPortText);
  if (![first, second].every(isWebUrl) || normalizedUrl(first) === normalizedUrl(second) ||
      ![port, relayPort].every((value) => Number.isInteger(value) && value >= 1 && value <= 65535)) {
    throw new Error('用法 node scripts/verify-bridge.cjs <已打开的预览 URL> <已打开的测试页 URL> [CDP 端口] [relay 端口]');
  }
  const service = new ConnectionService(new BridgeAdapter({ relayPort, takeoverPort: port }));
  try {
    const health = await service.bridgeStatus(port);
    assert.equal(health.relayAvailable, true, 'relay 未在线');
    assert.equal(health.extensionConnected, true, 'Chrome 中的 Bridge 尚未连接');
    assert.equal(health.discoveryAvailable, true, '接管端点不可用');
    assert.equal(health.version, '3.6.4', '标准 Bridge 验收需要 cdp-tunnel 3.6.4');
    const before = await service.run({ action: 'list', port });
    const observed = [];
    let recovery;
    for (const url of [first, second]) {
      const matches = before.filter((target) => normalizedUrl(target.url) === normalizedUrl(url));
      assert.equal(matches.length, 1, '每个测试地址应有一个明确的页签');
      const [{ id, selectionKey, title }] = matches;
      await service.run({ action: 'connect', port, targetId: id, selectionKey, title, url });
      const actual = await service.pageStatus();
      assert.equal(actual.target.id, id);
      assert.equal(normalizedUrl(actual.target.url), normalizedUrl(url));
      observed.push({ targetId: id, url: actual.target.url, title: actual.target.title, transport: actual.transport });
      if (url === second) recovery = await verifyRecovery(service, actual);
    }
    await observeReply(service.active.page, 'Target.detachFromTarget', () => service.run({ action: 'disconnect' }));
    assert.equal(service.status().connected, false);
    // cdp-tunnel 3.6.4 can reuse its target directory for two seconds.
    await delay(2100);
    const after = await service.run({ action: 'list', port });
    for (const { targetId, url } of observed) {
      assert.ok(after.some((target) => target.id === targetId && normalizedUrl(target.url) === normalizedUrl(url)),
        '断开后原测试页的 ID 和 URL 须保留');
    }
    console.log(JSON.stringify({ bridge: health.version, port, observed, recovery,
      detachAcknowledged: true, disconnected: true, pagesPreserved: true }));
  } finally {
    await service.dispose();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
