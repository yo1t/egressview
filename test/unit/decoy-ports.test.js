'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { DECOY_PORTS, DECOY_COOLDOWN_MS, decoyPortsReached, createDecoyWatch } = require('../../src/decoy-ports');

const NOW = 1_800_000_000_000;
const probe = (extra = {}) => ({
  networkProtocol: 'tcp', distinctPorts: 1, samplePorts: [3389], sourceAddress: '192.168.1.77',
  localAddress: '192.168.1.50', windowStartMs: NOW - 1000, ...extra,
});

describe('おとりのポート', () => {
  it('TCPで、おとりのポートに来たものだけを拾う。多くのポートを探る動きは別の通知に任せる', () => {
    assert.deepEqual(decoyPortsReached(probe({ distinctPorts: 2, samplePorts: [22, 3389] })), [3389]);
    assert.deepEqual(decoyPortsReached(probe({ samplePorts: [22] })), []);
    assert.deepEqual(decoyPortsReached(probe({ networkProtocol: 'udp' })), []);
    assert.deepEqual(decoyPortsReached(probe({ distinctPorts: 10 })), []);
  });

  it('Mac・Windowsのエージェントと同じ一覧を持つ', () => {
    const root = path.join(__dirname, '..', '..', 'apps');
    const list = (file, pattern) => fs.readFileSync(path.join(root, file), 'utf8').match(pattern)[1].split(',').map(Number);
    assert.deepEqual(list('agent-macos/Sources/EgressViewAgentCore/InboundProbeCounter.swift', /decoyPorts: Set<UInt16> = \[([^\]]+)\]/), DECOY_PORTS);
    assert.deepEqual(list('agent-windows/src/EgressView.Agent.Core/InboundProbes.cs', /DecoyPorts = new HashSet<int> \{([^}]+)\}/), DECOY_PORTS);
  });

  function setup(rows = []) {
    const sent = [];
    const state = { now: NOW, rows };
    const watch = createDecoyWatch({
      notifier: { notifyDecoyPort: async finding => { sent.push(finding); } },
      history: { getRecentNotifications: () => state.rows }, logger: { warn() {} }, now: () => state.now,
    });
    return { sent, state, report: (...probes) => watch.report({ agentId: 'a1', hostName: 'JAMESBOND', probes }) };
  }

  it('同じ送り元から同じコンピューターへは1日に1回だけ知らせる', async () => {
    const { sent, state, report } = setup();
    await report(probe());
    await report(probe({ samplePorts: [23] }));
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].ports, [3389]);
    await report(probe({ sourceAddress: '192.168.1.78' }));
    assert.equal(sent.length, 2);
    state.now += DECOY_COOLDOWN_MS;
    await report(probe());
    assert.equal(sent.length, 3);
  });

  it('再起動の前に知らせたものは、通知履歴から読み戻して繰り返さない', async () => {
    const { sent, report } = setup([{
      src: '192.168.1.77', detectedAt: NOW - 1000, threatTag: JSON.stringify({ kind: 'decoy-port', agentId: 'a1' }),
    }]);
    await report(probe());
    assert.equal(sent.length, 0);
  });
});
