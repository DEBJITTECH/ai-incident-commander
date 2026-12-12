import http from 'node:http';
import path from 'node:path';
import { pathToFileURL, URL } from 'node:url';

export const RELEASES = {
  'v1.4.2-stable': {
    version: 'v1.4.2-stable',
    commitSha: '9a4f21c',
    author: 'priya.sharma',
    message: 'chore(payments): harden currency fallback & release db connections in finally',
    timestampOffsetSec: -3600,
    faultType: null,
    summary: 'Healthy baseline release with normal latency (25-55ms) and 0% error budget burn.',
    diff: `--- a/src/routes/payments.js
+++ b/src/routes/payments.js
@@ -18,7 +18,8 @@ export async function processPayment(order) {
-  const currency = order.paymentMeta.currency;
+  const currency = order?.paymentMeta?.currency ?? 'INR';
   return await gateway.charge({ amount: order.total, currency });
 }`
  },
  'v1.5.0-null-pointer': {
    version: 'v1.5.0-null-pointer',
    commitSha: 'e7c83b4',
    author: 'rahul.verma',
    message: 'feat(payments): support multi-currency checkout payloads',
    timestampOffsetSec: 0,
    faultType: 'null_pointer',
    summary: 'Reads order.paymentMeta.currency without optional chaining when guest checkout omits paymentMeta.',
    diff: `--- a/src/routes/payments.js
+++ b/src/routes/payments.js
@@ -18,8 +18,9 @@ export async function processPayment(order) {
-  const currency = order?.paymentMeta?.currency ?? 'INR';
-  return await gateway.charge({ amount: order.total, currency });
+  // Assume nested paymentMeta is always provided by frontend v2
+  const currency = order.paymentMeta.currency.toUpperCase();
+  return await gateway.charge({ amount: order.total, currency });
 }`
  },
  'v1.5.1-db-pool-leak': {
    version: 'v1.5.1-db-pool-leak',
    commitSha: '3f91d02',
    author: 'arjun.nair',
    message: 'perf(orders): add manual transaction wrapper for batch inventory lock',
    timestampOffsetSec: 0,
    faultType: 'db_pool_leak',
    summary: 'Acquires pg-pool client before validation and skips client.release() on early return.',
    diff: `--- a/src/db/ordersRepo.js
+++ b/src/db/ordersRepo.js
@@ -41,9 +41,9 @@ export async function reserveInventory(items) {
   const client = await pool.connect();
-  try {
-    if (!items?.length) return [];
-    return await client.query('SELECT * FROM inventory FOR UPDATE');
-  } finally {
-    client.release();
-  }
+  if (!items?.length) return []; // BUG: leaks connection on empty cart
+  const res = await client.query('SELECT * FROM inventory FOR UPDATE');
+  return res.rows;
 }`
  },
  'v1.5.2-latency-spike': {
    version: 'v1.5.2-latency-spike',
    commitSha: 'b52a90e',
    author: 'sneha.patel',
    message: 'feat(fraud): enable synchronous deep-ML fraud scoring on every order',
    timestampOffsetSec: 0,
    faultType: 'latency_spike',
    summary: 'Calls external fraud-scoring endpoint synchronously with no circuit breaker or timeout cap.',
    diff: `--- a/src/services/fraudCheck.js
+++ b/src/services/fraudCheck.js
@@ -9,6 +9,7 @@ export async function verifyTransaction(tx) {
-  return await scoreAsyncWithTimeout(tx, { timeoutMs: 180 });
+  // Synchronous blocking call to external ML scorer
+  return await fetchFraudScoreBlocking(tx, { retries: 4, timeoutMs: 4000 });
 }`
  },
  'v1.5.3-memory-pressure': {
    version: 'v1.5.3-memory-pressure',
    commitSha: 'c18e44f',
    author: 'karthik.rao',
    message: 'perf(inventory): add unbounded in-memory SKU cache for catalog reads',
    timestampOffsetSec: 0,
    faultType: 'memory_pressure',
    summary: 'Caches full request payloads in an unbounded Map without LRU eviction or TTL.',
    diff: `--- a/src/cache/skuCache.js
+++ b/src/cache/skuCache.js
@@ -4,7 +4,8 @@
-const cache = new LRUCache({ max: 500, ttl: 60_000 });
+const cache = new Map(); // Unbounded cache retains buffers per request
 export function rememberPayload(key, payload) {
-  cache.set(key, payload);
+  cache.set(key + ':' + Date.now(), Buffer.alloc(64 * 1024, payload));
 }`
  }
};

const LATENCY_BUCKETS = [0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0];
const ROUTES = [
  { method: 'GET', route: '/api/orders', weight: 0.35 },
  { method: 'POST', route: '/api/orders', weight: 0.2 },
  { method: 'POST', route: '/api/payments', weight: 0.25 },
  { method: 'GET', route: '/api/inventory', weight: 0.2 }
];

function createMetricsState() {
  return {
    requestsTotal: new Map(),
    durationBuckets: new Map(),
    durationSum: new Map(),
    durationCount: new Map(),
    activeDbConnections: 12,
    maxDbConnections: 100,
    memoryRssBytes: 148 * 1024 * 1024,
    memoryLimitBytes: 512 * 1024 * 1024,
    eventLoopLagSeconds: 0.004,
    queueDepth: 2
  };
}

function keyFor(obj) {
  return JSON.stringify(obj);
}

function formatLabels(labels) {
  const entries = Object.entries(labels)
    .map(([k, v]) => `${k}="${String(v).replace(/"/g, '\\"')}"`)
    .join(',');
  return entries ? `{${entries}}` : '';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createDemoApp(options = {}) {
  const port = options.port ?? Number(process.env.PORT || 4001);
  const enableBgTraffic = options.enableBackgroundTraffic ?? process.env.ENABLE_BACKGROUND_TRAFFIC !== 'false';

  let currentVersion = 'v1.4.2-stable';
  let lastHealthyVersion = 'v1.4.2-stable';
  let deployedAt = new Date().toISOString();
  let trafficEnabled = enableBgTraffic;
  let targetRps = 4;
  let faultIntensity = 0;

  const metrics = createMetricsState();
  const logs = [];
  const deployHistory = [
    {
      id: 'dep-001',
      version: 'v1.4.2-stable',
      commitSha: RELEASES['v1.4.2-stable'].commitSha,
      author: RELEASES['v1.4.2-stable'].author,
      message: RELEASES['v1.4.2-stable'].message,
      timestamp: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
      status: 'healthy'
    }
  ];

  function addLog(level, route, message, extra = {}) {
    const entry = {
      id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      level,
      service: 'faultlab-api',
      version: currentVersion,
      route,
      message,
      ...extra
    };
    logs.push(entry);
    if (logs.length > 400) logs.shift();
    if (process.env.LOG_STDOUT === 'true') {
      console.log(JSON.stringify(entry));
    }
    return entry;
  }

  function recordRequestMetric(method, route, status, durationSec) {
    const reqKey = keyFor({ method, route, status: String(status), version: currentVersion });
    metrics.requestsTotal.set(reqKey, (metrics.requestsTotal.get(reqKey) || 0) + 1);

    const sumKey = keyFor({ route });
    metrics.durationSum.set(sumKey, (metrics.durationSum.get(sumKey) || 0) + durationSec);
    metrics.durationCount.set(sumKey, (metrics.durationCount.get(sumKey) || 0) + 1);

    for (const le of LATENCY_BUCKETS) {
      if (durationSec <= le) {
        const bKey = keyFor({ route, le: String(le) });
        metrics.durationBuckets.set(bKey, (metrics.durationBuckets.get(bKey) || 0) + 1);
      }
    }
    const infKey = keyFor({ route, le: '+Inf' });
    metrics.durationBuckets.set(infKey, (metrics.durationBuckets.get(infKey) || 0) + 1);
  }

  function simulateOutcome(route) {
    const release = RELEASES[currentVersion] || RELEASES['v1.4.2-stable'];
    const fault = release.faultType;

    // Default healthy characteristics
    let status = 200;
    let latencyMs = 22 + Math.random() * 35;

    if (!fault) {
      metrics.activeDbConnections = Math.max(8, Math.min(24, Math.round(12 + (Math.random() - 0.5) * 6)));
      metrics.memoryRssBytes = Math.round((144 + Math.random() * 14) * 1024 * 1024);
      metrics.eventLoopLagSeconds = Number((0.003 + Math.random() * 0.005).toFixed(4));
      metrics.queueDepth = Math.floor(1 + Math.random() * 4);
      return { status, latencyMs, errorLog: null };
    }

    faultIntensity = Math.min(1, faultIntensity + 0.12);

    if (fault === 'null_pointer') {
      if (route === '/api/payments' && Math.random() < 0.72) {
        status = 500;
        latencyMs = 15 + Math.random() * 25;
        return {
          status,
          latencyMs,
          errorLog: {
            level: 'ERROR',
            message: "TypeError: Cannot read properties of undefined (reading 'currency')",
            stack:
              "TypeError: Cannot read properties of undefined (reading 'currency')\n    at processPayment (src/routes/payments.js:21:40)\n    at handleCheckout (src/routes/payments.js:48:18)"
          }
        };
      }
      if (route === '/api/orders' && Math.random() < 0.18) {
        status = 502;
        latencyMs = 45 + Math.random() * 40;
        return {
          status,
          latencyMs,
          errorLog: {
            level: 'ERROR',
            message: 'Downstream payments service returned HTTP 500 during order confirmation'
          }
        };
      }
    }

    if (fault === 'db_pool_leak') {
      metrics.activeDbConnections = Math.min(100, Math.round(78 + faultIntensity * 22));
      metrics.queueDepth = Math.round(18 + faultIntensity * 34);
      if ((route === '/api/orders' || route === '/api/payments') && Math.random() < 0.65) {
        status = 503;
        latencyMs = 680 + Math.random() * 950;
        return {
          status,
          latencyMs,
          errorLog: {
            level: 'ERROR',
            message: `PoolExhaustedError: Timeout acquiring connection from pg-pool (${metrics.activeDbConnections}/100 active) after 5000ms`,
            stack:
              'PoolExhaustedError: Timeout acquiring connection from pg-pool\n    at reserveInventory (src/db/ordersRepo.js:44:22)\n    at Pool.connect (node_modules/pg-pool/index.js:198:11)'
          }
        };
      }
      latencyMs = 340 + Math.random() * 420;
    }

    if (fault === 'latency_spike') {
      metrics.queueDepth = Math.round(24 + faultIntensity * 40);
      metrics.eventLoopLagSeconds = Number((0.045 + Math.random() * 0.08).toFixed(4));
      if (route === '/api/payments' || route === '/api/orders') {
        latencyMs = 950 + Math.random() * 1450;
        if (Math.random() < 0.42) {
          status = 504;
          return {
            status,
            latencyMs,
            errorLog: {
              level: 'ERROR',
              message: `UpstreamTimeoutError: fraud-service exceeded 1500ms SLA (waited ${Math.round(latencyMs)}ms)`,
              stack:
                'UpstreamTimeoutError: fraud-service exceeded 1500ms SLA\n    at verifyTransaction (src/services/fraudCheck.js:12:10)'
            }
          };
        }
      } else {
        latencyMs = 190 + Math.random() * 220;
      }
    }

    if (fault === 'memory_pressure') {
      const targetMb = Math.min(492, 340 + faultIntensity * 145 + Math.random() * 15);
      metrics.memoryRssBytes = Math.round(targetMb * 1024 * 1024);
      metrics.eventLoopLagSeconds = Number((0.065 + faultIntensity * 0.14).toFixed(4));
      latencyMs = 420 + Math.random() * 880;
      if (Math.random() < 0.38) {
        status = 503;
        return {
          status,
          latencyMs,
          errorLog: {
            level: 'ERROR',
            message: `HeapMemoryWarning: RSS ${Math.round(targetMb)}MB / 512MB (${Math.round((targetMb / 512) * 100)}%) - GC pause stalled request`,
            stack:
              'RangeError: Allocation failed - process memory near container cgroup limit\n    at rememberPayload (src/cache/skuCache.js:7:5)'
          }
        };
      }
    }

    return { status, latencyMs, errorLog: null };
  }

  async function executeSimulatedRequest(method, route, applyDelay = false) {
    const outcome = simulateOutcome(route);
    if (applyDelay) {
      await sleep(Math.min(outcome.latencyMs, 250));
    }
    recordRequestMetric(method, route, outcome.status, outcome.latencyMs / 1000);
    if (outcome.errorLog) {
      addLog(outcome.errorLog.level, route, outcome.errorLog.message, {
        status: outcome.status,
        latencyMs: Math.round(outcome.latencyMs),
        stack: outcome.errorLog.stack
      });
    } else if (Math.random() < 0.25) {
      addLog('INFO', route, `${method} ${route} completed in ${Math.round(outcome.latencyMs)}ms`, {
        status: outcome.status,
        latencyMs: Math.round(outcome.latencyMs)
      });
    }
    return outcome;
  }

  function deployVersion(version, reason = 'manual_deploy') {
    if (!RELEASES[version]) {
      return null;
    }
    const prev = currentVersion;
    currentVersion = version;
    deployedAt = new Date().toISOString();
    faultIntensity = RELEASES[version].faultType ? 0.35 : 0;
    if (!RELEASES[version].faultType) {
      metrics.activeDbConnections = 12;
      metrics.memoryRssBytes = 148 * 1024 * 1024;
      metrics.eventLoopLagSeconds = 0.004;
      metrics.queueDepth = 2;
    }

    const release = RELEASES[version];
    if (!release.faultType) {
      lastHealthyVersion = version;
    }
    const depEntry = {
      id: `dep-${String(deployHistory.length + 1).padStart(3, '0')}`,
      version,
      previousVersion: prev,
      lastHealthyVersion,
      commitSha: release.commitSha,
      author: release.author,
      message: release.message,
      timestamp: deployedAt,
      reason,
      status: release.faultType ? 'degraded' : 'healthy'
    };
    deployHistory.unshift(depEntry);
    if (deployHistory.length > 30) deployHistory.pop();

    addLog(
      release.faultType ? 'WARN' : 'INFO',
      '/admin/deploy',
      `Deployed ${version} (${release.commitSha}) via ${reason}: ${release.message}`,
      { commitSha: release.commitSha, author: release.author }
    );
    return depEntry;
  }

  function renderPrometheusMetrics() {
    const lines = [
      '# HELP http_requests_total Total HTTP requests handled by FaultLab API',
      '# TYPE http_requests_total counter'
    ];
    for (const [rawKey, value] of metrics.requestsTotal.entries()) {
      lines.push(`http_requests_total${formatLabels(JSON.parse(rawKey))} ${value}`);
    }

    lines.push(
      '# HELP http_request_duration_seconds Request latency histogram in seconds',
      '# TYPE http_request_duration_seconds histogram'
    );
    for (const [rawKey, value] of metrics.durationBuckets.entries()) {
      lines.push(`http_request_duration_seconds_bucket${formatLabels(JSON.parse(rawKey))} ${value}`);
    }
    for (const [rawKey, value] of metrics.durationSum.entries()) {
      lines.push(`http_request_duration_seconds_sum${formatLabels(JSON.parse(rawKey))} ${value.toFixed(4)}`);
    }
    for (const [rawKey, value] of metrics.durationCount.entries()) {
      lines.push(`http_request_duration_seconds_count${formatLabels(JSON.parse(rawKey))} ${value}`);
    }

    lines.push(
      '# HELP active_db_connections Active PostgreSQL pool connections',
      '# TYPE active_db_connections gauge',
      `active_db_connections ${metrics.activeDbConnections}`,
      '# HELP db_pool_max_connections Max PostgreSQL pool size',
      '# TYPE db_pool_max_connections gauge',
      `db_pool_max_connections ${metrics.maxDbConnections}`,
      '# HELP process_resident_memory_bytes Resident memory size in bytes',
      '# TYPE process_resident_memory_bytes gauge',
      `process_resident_memory_bytes ${metrics.memoryRssBytes}`,
      '# HELP container_memory_limit_bytes Container memory cgroup limit in bytes',
      '# TYPE container_memory_limit_bytes gauge',
      `container_memory_limit_bytes ${metrics.memoryLimitBytes}`,
      '# HELP nodejs_eventloop_lag_seconds Event loop lag in seconds',
      '# TYPE nodejs_eventloop_lag_seconds gauge',
      `nodejs_eventloop_lag_seconds ${metrics.eventLoopLagSeconds}`,
      '# HELP job_queue_depth Pending async worker jobs',
      '# TYPE job_queue_depth gauge',
      `job_queue_depth ${metrics.queueDepth}`
    );

    return `${lines.join('\n')}\n`;
  }

  function pickWeightedRoute() {
    const r = Math.random();
    let acc = 0;
    for (const item of ROUTES) {
      acc += item.weight;
      if (r <= acc) return item;
    }
    return ROUTES[0];
  }

  const trafficTimer = setInterval(() => {
    if (!trafficEnabled) return;
    const count = Math.max(1, Math.round(targetRps / 2));
    for (let i = 0; i < count; i++) {
      const picked = pickWeightedRoute();
      void executeSimulatedRequest(picked.method, picked.route, false);
    }
  }, 500);
  trafficTimer.unref();

  async function readJsonBody(req) {
    const chunks = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      totalBytes += chunk.length;
      if (totalBytes > 1024 * 1024) {
        const err = new Error('Request body too large');
        err.statusCode = 413;
        throw err;
      }
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      const err = new Error('Invalid JSON payload');
      err.statusCode = 400;
      throw err;
    }
  }

  function sendJson(res, code, payload) {
    res.writeHead(code, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
    });
    res.end(JSON.stringify(payload));
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://localhost:${port}`);
    const pathname = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
      });
      res.end();
      return;
    }

    try {
      if (pathname === '/metrics') {
        res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
        res.end(renderPrometheusMetrics());
        return;
      }

      if (pathname === '/health') {
        const release = RELEASES[currentVersion];
        return sendJson(res, 200, {
          status: release.faultType ? 'degraded' : 'healthy',
          version: currentVersion,
          deployedAt,
          dbPoolPct: Math.round((metrics.activeDbConnections / metrics.maxDbConnections) * 100),
          memoryPct: Math.round((metrics.memoryRssBytes / metrics.memoryLimitBytes) * 100),
          queueDepth: metrics.queueDepth
        });
      }

      if (pathname === '/admin/state' && req.method === 'GET') {
        return sendJson(res, 200, {
          currentVersion,
          lastHealthyVersion,
          deployedAt,
          trafficEnabled,
          targetRps,
          release: RELEASES[currentVersion],
          releases: Object.values(RELEASES),
          deployHistory,
          gauges: {
            activeDbConnections: metrics.activeDbConnections,
            maxDbConnections: metrics.maxDbConnections,
            memoryRssMb: Math.round(metrics.memoryRssBytes / (1024 * 1024)),
            memoryLimitMb: Math.round(metrics.memoryLimitBytes / (1024 * 1024)),
            eventLoopLagMs: Number((metrics.eventLoopLagSeconds * 1000).toFixed(2)),
            queueDepth: metrics.queueDepth
          }
        });
      }

      if (pathname === '/admin/logs' && req.method === 'GET') {
        const limit = Math.min(200, Number(url.searchParams.get('limit') || 60));
        const level = url.searchParams.get('level');
        const route = url.searchParams.get('route');
        const version = url.searchParams.get('version');
        const since = url.searchParams.get('since');
        let filtered = logs;
        if (level && level !== 'ALL') filtered = filtered.filter((l) => l.level === level);
        if (route && route !== 'ALL') filtered = filtered.filter((l) => l.route === route);
        if (version) filtered = filtered.filter((l) => l.version === version);
        if (since) filtered = filtered.filter((l) => l.timestamp >= since);
        return sendJson(res, 200, { logs: filtered.slice(-limit) });
      }

      if (pathname === '/admin/deploy' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const dep = deployVersion(body.version, body.reason || 'manual_deploy');
        if (!dep) {
          return sendJson(res, 400, { error: `Unknown version: ${body.version}` });
        }
        return sendJson(res, 200, { deployment: dep, release: RELEASES[body.version] });
      }

      if (pathname === '/admin/traffic' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (typeof body.enabled === 'boolean') trafficEnabled = body.enabled;
        if (typeof body.rps === 'number') targetRps = Math.max(1, Math.min(60, body.rps));
        const burst = Math.min(80, Number(body.burst || 0));
        const results = [];
        for (let i = 0; i < burst; i++) {
          const picked = body.route ? { method: 'POST', route: body.route } : pickWeightedRoute();
          results.push(await executeSimulatedRequest(picked.method, picked.route, false));
        }
        return sendJson(res, 200, {
          trafficEnabled,
          targetRps,
          burstExecuted: results.length
        });
      }

      if (pathname.startsWith('/api/')) {
        const outcome = await executeSimulatedRequest(req.method, pathname, true);
        return sendJson(res, outcome.status, {
          ok: outcome.status < 400,
          route: pathname,
          version: currentVersion,
          latencyMs: Math.round(outcome.latencyMs),
          error: outcome.errorLog ? outcome.errorLog.message : undefined
        });
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, err.statusCode || 500, { error: err.message });
    }
  });

  return {
    server,
    deployVersion,
    executeSimulatedRequest,
    renderPrometheusMetrics,
    getState: () => ({ currentVersion, lastHealthyVersion, deployHistory, logs, metrics }),
    stop: () => {
      clearInterval(trafficTimer);
      return new Promise((resolve) => server.close(resolve));
    }
  };
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  const port = Number(process.env.PORT || 4001);
  const app = createDemoApp({ port });
  app.server.listen(port, () => {
    console.log(`FaultLab Demo API listening on http://localhost:${port}`);
  });
}
