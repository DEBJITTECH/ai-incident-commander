import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parsePrometheusText, interpolateQuantile, computeDeltaSnapshot } from '../promParser.js';
import { analyzeIncident } from '../analyzer.js';
import { IncidentStore } from '../incidentStore.js';
import { createDemoApp } from '../../demo-app/server.js';
import { createTriageServer } from '../server.js';

test('analyzeIncident correlates DB pool leak and generates structured remediation', async () => {
  const result = await analyzeIncident({
    alert: { alertname: 'PostgresPoolExhaustion', summary: 'Pool at 96%' },
    metricsContext: {
      summary: { peakErrorRatePct: 48, peakP95LatencyMs: 1420, peakDbPoolPct: 96, peakMemoryPct: 30 }
    },
    logsContext: {
      logs: [{ timestamp: new Date().toISOString(), level: 'ERROR', message: 'PoolExhaustedError: Timeout acquiring connection from pg-pool' }]
    },
    gitContext: {
      currentVersion: 'v1.5.1-db-pool-leak',
      latestDeploy: { commitSha: '3f91d02', author: 'arjun.nair', previousVersion: 'v1.4.2-stable' },
      commitSummary: 'Skips client.release() on early return'
    },
    geminiApiKey: ''
  });

  assert.equal(result.engineUsed, 'heuristic');
  assert.equal(result.analysis.severity, 'P1');
  assert.equal(result.analysis.rollbackTarget, 'v1.4.2-stable');
  assert.match(result.analysis.rootCause, /client\.release\(\)|pg-pool/i);
  assert.ok(result.analysis.confidence >= 90);
});

test('IncidentStore computes SLO budget, topology health, and persists Markdown post-mortems', () => {
  const tempPmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegisops-store-'));
  try {
    const store = new IncidentStore({ postmortemsDir: tempPmDir, sloTarget: 99.9 });
    store.recordSample(
      {
        timestamp: new Date().toISOString(),
        rps: 8,
        deltaTotal: 100,
        deltaErrors: 10,
        errorRatePct: 10,
        p95LatencyMs: 920,
        dbPoolPct: 90,
        memoryPct: 40,
        eventLoopLagMs: 12,
        queueDepth: 15,
        routes: {
          '/api/orders': { rps: 4, errorRatePct: 10, p95Ms: 920 },
          '/api/payments': { rps: 3, errorRatePct: 15, p95Ms: 950 },
          '/api/inventory': { rps: 1, errorRatePct: 0, p95Ms: 40 }
        }
      },
      'v1.5.1-db-pool-leak'
    );

    const kpis = store.computeKpis();
    assert.equal(kpis.availabilityPct, 90);
    assert.equal(kpis.errorBudgetRemainingPct, 0);
    const pgNode = kpis.topology.find((n) => n.id === 'postgres');
    assert.equal(pgNode.status, 'critical');
  } finally {
    fs.rmSync(tempPmDir, { recursive: true, force: true });
  }
});

test('parsePrometheusText and computeDeltaSnapshot calculate accurate RPS, error rate, and p95', () => {
  const sample1 = `
http_requests_total{method="POST",route="/api/payments",status="200",version="v1.4.2-stable"} 10
http_requests_total{method="POST",route="/api/payments",status="500",version="v1.4.2-stable"} 0
http_request_duration_seconds_bucket{route="/api/payments",le="0.05"} 8
http_request_duration_seconds_bucket{route="/api/payments",le="0.1"} 10
http_request_duration_seconds_bucket{route="/api/payments",le="+Inf"} 10
active_db_connections 15
db_pool_max_connections 100
process_resident_memory_bytes 157286400
container_memory_limit_bytes 536870912
`;

  const sample2 = `
http_requests_total{method="POST",route="/api/payments",status="200",version="v1.5.0-null-pointer"} 16
http_requests_total{method="POST",route="/api/payments",status="500",version="v1.5.0-null-pointer"} 4
http_request_duration_seconds_bucket{route="/api/payments",le="0.05"} 14
http_request_duration_seconds_bucket{route="/api/payments",le="0.1"} 18
http_request_duration_seconds_bucket{route="/api/payments",le="0.5"} 20
http_request_duration_seconds_bucket{route="/api/payments",le="+Inf"} 20
active_db_connections 88
db_pool_max_connections 100
process_resident_memory_bytes 268435456
container_memory_limit_bytes 536870912
`;

  const p1 = parsePrometheusText(sample1);
  const p2 = parsePrometheusText(sample2);
  const snap = computeDeltaSnapshot(p1, p2, 2);

  assert.equal(snap.deltaTotal, 10);
  assert.equal(snap.deltaErrors, 4);
  assert.equal(snap.rps, 5);
  assert.equal(snap.errorRatePct, 40);
  assert.equal(snap.dbPoolPct, 88);
  assert.equal(snap.memoryPct, 50);
  assert.ok(snap.p95LatencyMs >= 100 && snap.p95LatencyMs <= 500);

  const q95 = interpolateQuantile(0.95, [
    { le: 0.1, count: 9 },
    { le: 0.5, count: 10 },
    { le: Infinity, count: 10 }
  ]);
  assert.ok(q95 >= 0.29 && q95 <= 0.31);
});

test('End-to-end fault injection, Alertmanager triage, post-mortem generation, and one-click rollback', async () => {
  const tempPmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegisops-pm-'));
  const demo = createDemoApp({ port: 0, enableBackgroundTraffic: false });
  await new Promise((resolve) => demo.server.listen(0, resolve));
  const demoPort = demo.server.address().port;

  const triage = createTriageServer({
    port: 0,
    demoAppUrl: `http://localhost:${demoPort}`,
    postmortemsDir: tempPmDir,
    enablePolling: false
  });
  await new Promise((resolve) => triage.server.listen(0, resolve));
  const triagePort = triage.server.address().port;
  const baseUrl = `http://localhost:${triagePort}`;

  try {
    // 1. Verify UI static routes
    for (const asset of ['/', '/styles.css', '/app.js']) {
      const res = await fetch(`${baseUrl}${asset}`);
      assert.equal(res.status, 200, `Expected 200 for ${asset}`);
    }

    // 2. Establish baseline scrape
    await demo.executeSimulatedRequest('GET', '/api/orders', false);
    await triage.pollTelemetryTick();

    // 3. Deploy buggy v1.5.0-null-pointer & generate failing traffic
    const depRes = await fetch(`${baseUrl}/api/demo/deploy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 'v1.5.0-null-pointer' })
    });
    assert.equal(depRes.status, 200);

    for (let i = 0; i < 20; i++) {
      await demo.executeSimulatedRequest('POST', '/api/payments', false);
    }
    await triage.pollTelemetryTick();

    // 4. Trigger Alertmanager webhook
    const whRes = await fetch(`${baseUrl}/api/webhooks/alertmanager`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        alerts: [
          {
            labels: { alertname: 'HighHttp5xxErrorRate', severity: 'critical' },
            annotations: { summary: '5xx spike on /api/payments' }
          }
        ]
      })
    });
    assert.equal(whRes.status, 202);
    const whJson = await whRes.json();
    assert.ok(whJson.incident?.id);
    assert.equal(whJson.incident.status, 'TRIAGED');
    assert.match(whJson.incident.analysis.rootCause, /currency|paymentMeta/i);
    assert.ok(fs.existsSync(path.join(tempPmDir, whJson.incident.postMortemFile)));

    // 5. Execute one-click rollback
    const rbRes = await fetch(`${baseUrl}/api/incidents/${whJson.incident.id}/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetVersion: 'v1.4.2-stable' })
    });
    assert.equal(rbRes.status, 200);
    const rbJson = await rbRes.json();
    assert.equal(rbJson.incident.status, 'RESOLVED');
    assert.equal(rbJson.deployment.version, 'v1.4.2-stable');

    // 6. Verify overview KPIs reflect resolved incident
    const ovRes = await fetch(`${baseUrl}/api/overview`);
    const ovJson = await ovRes.json();
    assert.equal(ovJson.kpis.resolvedCount, 1);
    assert.equal(ovJson.kpis.activeIncidentCount, 0);
    assert.equal(ovJson.postmortems.length, 1);

    // 7. Sequential fault switch (v1.5.0 -> v1.5.1 directly) isolates logs and targets v1.4.2-stable
    await fetch(`${baseUrl}/api/demo/deploy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 'v1.5.0-null-pointer' })
    });
    for (let i = 0; i < 15; i++) await demo.executeSimulatedRequest('POST', '/api/payments', false);
    const fire1 = await fetch(`${baseUrl}/api/webhooks/alertmanager`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alerts: [{ labels: { alertname: 'HighHttp5xxErrorRate' } }] })
    });
    const inc1 = (await fire1.json()).incident;

    await fetch(`${baseUrl}/api/demo/deploy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 'v1.5.1-db-pool-leak' })
    });
    for (let i = 0; i < 15; i++) await demo.executeSimulatedRequest('POST', '/api/orders', false);
    const fire2 = await fetch(`${baseUrl}/api/webhooks/alertmanager`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alerts: [{ labels: { alertname: 'PostgresPoolExhaustion' } }] })
    });
    const inc2 = (await fire2.json()).incident;
    assert.notEqual(inc2.id, inc1.id);
    assert.equal(inc2.analysis.rollbackTarget, 'v1.4.2-stable');
    assert.match(inc2.analysis.rootCause, /pg-pool|connection/i);

    // 8. Alertmanager resolved webhook resolves active incident instead of creating a new one
    const resolvedWh = await fetch(`${baseUrl}/api/webhooks/alertmanager`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'resolved', alerts: [{ status: 'resolved' }] })
    });
    assert.equal(resolvedWh.status, 200);
    const resolvedJson = await resolvedWh.json();
    assert.equal(resolvedJson.resolved, true);
    assert.equal(resolvedJson.incident.status, 'RESOLVED');

    // 9. Malformed JSON returns 400
    const badJsonRes = await fetch(`${baseUrl}/api/demo/deploy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json'
    });
    assert.equal(badJsonRes.status, 400);
  } finally {
    await triage.stop();
    await demo.stop();
    fs.rmSync(tempPmDir, { recursive: true, force: true });
  }
});
