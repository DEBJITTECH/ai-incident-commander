import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { parsePrometheusText, computeDeltaSnapshot } from './promParser.js';
import { collectPrometheusContext } from './collectors/prometheusCollector.js';
import { collectLokiLogs } from './collectors/lokiCollector.js';
import { collectGitDeploymentContext } from './collectors/gitHistoryCollector.js';
import { analyzeIncident } from './analyzer.js';
import { IncidentStore } from './incidentStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

export function createTriageServer(options = {}) {
  const port = options.port ?? Number(process.env.PORT || 4000);
  const demoAppUrl = (options.demoAppUrl || process.env.DEMO_APP_URL || 'http://localhost:4001').replace(/\/$/, '');
  const prometheusUrl = options.prometheusUrl || process.env.PROMETHEUS_URL || '';
  const lokiUrl = options.lokiUrl || process.env.LOKI_URL || '';
  const postmortemsDir =
    options.postmortemsDir || process.env.POSTMORTEMS_DIR || path.resolve(__dirname, '../postmortems');
  const publicDir = options.publicDir || path.resolve(__dirname, 'public');

  const config = {
    geminiApiKey: options.geminiApiKey ?? process.env.GEMINI_API_KEY ?? '',
    autoRollback: false,
    sloTarget: 99.9
  };

  const store = new IncidentStore({ postmortemsDir, sloTarget: config.sloTarget });
  const sseClients = new Set();

  let prevParsedMetrics = null;
  let prevScrapeMs = 0;
  let consecutiveBreaches = 0;
  let triageInFlight = false;
  let demoStateCache = {
    currentVersion: 'v1.4.2-stable',
    releases: [],
    deployHistory: []
  };

  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      res.write(payload);
    }
  }

  async function runTriagePipeline(alertPayload) {
    if (triageInFlight) return null;
    triageInFlight = true;
    try {
      const gitContext = await collectGitDeploymentContext({ demoAppUrl });
      const [metricsContext, logsContext] = await Promise.all([
        collectPrometheusContext({ prometheusUrl, historyBuffer: store.history }),
        collectLokiLogs({
          lokiUrl,
          demoAppUrl,
          version: gitContext.currentVersion,
          since: gitContext.deployedAt
        })
      ]);

      const analysisResult = await analyzeIncident({
        alert: alertPayload,
        metricsContext,
        logsContext,
        gitContext,
        geminiApiKey: config.geminiApiKey
      });

      const { incident, created } = store.createOrUpdateIncident({
        alert: alertPayload,
        version: gitContext.currentVersion || demoStateCache.currentVersion,
        analysisResult,
        metricsSnapshot: metricsContext.summary,
        logsSample: logsContext.logs,
        gitContext
      });

      broadcast('incident', { incident, created });

      if (created && config.autoRollback && analysisResult.analysis.rollbackTarget) {
        await performRollback(incident.id, analysisResult.analysis.rollbackTarget, 'auto_rollback');
      }

      return incident;
    } finally {
      triageInFlight = false;
    }
  }

  async function performRollback(incidentId, targetVersion = 'v1.4.2-stable', reason = 'one_click_rollback') {
    const depRes = await fetch(`${demoAppUrl}/admin/deploy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: targetVersion, reason }),
      signal: AbortSignal.timeout(4000)
    });
    if (!depRes.ok) {
      throw new Error(`Rollback failed: HTTP ${depRes.status}`);
    }
    const depJson = await depRes.json();
    demoStateCache.currentVersion = targetVersion;
    store.recordDeployMarker(targetVersion, depJson.deployment?.commitSha);
    consecutiveBreaches = 0;

    const resolved = store.resolveIncident(
      incidentId,
      `Rolled back service to ${targetVersion} (${reason})`
    );
    broadcast('incident', { incident: resolved, created: false });
    return { deployment: depJson.deployment, incident: resolved };
  }

  async function pollTelemetryTick() {
    try {
      const [metricsRes, stateRes, logsRes] = await Promise.all([
        fetch(`${demoAppUrl}/metrics`, { signal: AbortSignal.timeout(2000) }),
        fetch(`${demoAppUrl}/admin/state`, { signal: AbortSignal.timeout(2000) }),
        fetch(`${demoAppUrl}/admin/logs?limit=35`, { signal: AbortSignal.timeout(2000) })
      ]);

      if (!metricsRes.ok) return;
      const metricsText = await metricsRes.text();
      const parsed = parsePrometheusText(metricsText);
      const nowMs = Date.now();

      if (stateRes.ok) {
        demoStateCache = await stateRes.json();
      }
      const logsJson = logsRes.ok ? await logsRes.json() : { logs: [] };

      if (prevParsedMetrics) {
        const elapsedSec = (nowMs - prevScrapeMs) / 1000;
        const sample = computeDeltaSnapshot(prevParsedMetrics, parsed, elapsedSec);
        store.recordSample(sample, demoStateCache.currentVersion);

        // Evaluate autonomous alert rules (mirrors Prometheus alert_rules.yml)
        const breachReason = evaluateAlertRules(sample);
        if (breachReason) {
          consecutiveBreaches += 1;
          if (consecutiveBreaches >= 2 && !store.getActiveIncident()) {
            void runTriagePipeline({
              alertname: breachReason.alertname,
              severity: 'critical',
              summary: breachReason.summary
            });
          }
        } else {
          consecutiveBreaches = 0;
        }

        broadcast('telemetry', {
          kpis: store.computeKpis(),
          latestPoint: sample,
          demoState: {
            currentVersion: demoStateCache.currentVersion,
            trafficEnabled: demoStateCache.trafficEnabled,
            targetRps: demoStateCache.targetRps,
            releases: demoStateCache.releases,
            deployHistory: demoStateCache.deployHistory
          },
          logs: (logsJson.logs || []).slice(-25),
          activeIncident: store.getActiveIncident()
        });
      }

      prevParsedMetrics = parsed;
      prevScrapeMs = nowMs;
    } catch {
      // Demo-app might still be starting up
    }
  }

  function evaluateAlertRules(sample) {
    if (sample.errorRatePct >= 8) {
      return {
        alertname: 'HighHttp5xxErrorRate',
        summary: `5xx error rate surged to ${sample.errorRatePct}% (threshold 8%)`
      };
    }
    if (sample.p95LatencyMs >= 750) {
      return {
        alertname: 'HighP95LatencySLA',
        summary: `p95 latency reached ${sample.p95LatencyMs}ms (SLA threshold 750ms)`
      };
    }
    if (sample.dbPoolPct >= 82) {
      return {
        alertname: 'PostgresPoolExhaustion',
        summary: `PostgreSQL connection pool at ${sample.dbPoolPct}% capacity`
      };
    }
    if (sample.memoryPct >= 80) {
      return {
        alertname: 'ContainerMemoryPressure',
        summary: `Container RSS memory reached ${sample.memoryPct}% of limit`
      };
    }
    return null;
  }

  const enablePolling = options.enablePolling ?? process.env.DISABLE_POLLING !== 'true';
  let pollTimer = null;
  if (enablePolling) {
    pollTimer = setInterval(() => void pollTelemetryTick(), 2000);
    pollTimer.unref();
    setTimeout(() => void pollTelemetryTick(), 400);
  }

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

  function sendJson(res, code, data) {
    res.writeHead(code, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
    });
    res.end(JSON.stringify(data));
  }

  function serveStatic(res, reqPath) {
    const cleanPath = reqPath === '/' ? '/index.html' : reqPath;
    const filePath = path.join(publicDir, path.normalize(cleanPath).replace(/^(\.\.[/\\])+/, ''));
    if (!filePath.startsWith(publicDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      return false;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
    return true;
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
      if (pathname === '/health') {
        return sendJson(res, 200, {
          status: 'ok',
          geminiConfigured: Boolean(config.geminiApiKey),
          demoAppUrl
        });
      }

      if (pathname === '/api/stream' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*'
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (pathname === '/api/overview' && req.method === 'GET') {
        return sendJson(res, 200, {
          kpis: store.computeKpis(),
          history: store.history,
          deployMarkers: store.deployMarkers,
          incidents: store.incidents,
          activeIncident: store.getActiveIncident(),
          demoState: demoStateCache,
          postmortems: store.listPostMortems(),
          settings: {
            geminiConfigured: Boolean(config.geminiApiKey),
            autoRollback: config.autoRollback,
            sloTarget: config.sloTarget
          }
        });
      }

      // Real Prometheus Alertmanager Webhook
      if (pathname === '/api/webhooks/alertmanager' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const firstAlert = body.alerts?.[0] || {};
        const isResolved =
          body.status === 'resolved' ||
          (Array.isArray(body.alerts) && body.alerts.length > 0 && body.alerts.every((a) => a.status === 'resolved'));

        if (isResolved) {
          const active = store.getActiveIncident();
          const resolved = active
            ? store.resolveIncident(active.id, 'Alertmanager reported alert resolved')
            : null;
          if (resolved) broadcast('incident', { incident: resolved, created: false });
          return sendJson(res, 200, { received: true, resolved: Boolean(resolved), incident: resolved });
        }

        const alertPayload = {
          alertname: firstAlert.labels?.alertname || body.commonLabels?.alertname || 'AlertmanagerAlert',
          severity: firstAlert.labels?.severity || 'critical',
          summary: firstAlert.annotations?.summary || firstAlert.annotations?.description || 'Alert fired by Alertmanager'
        };
        const incident = await runTriagePipeline(alertPayload);
        return sendJson(res, 202, { received: true, incident });
      }

      if (pathname === '/api/demo/deploy' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const depRes = await fetch(`${demoAppUrl}/admin/deploy`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ version: body.version, reason: 'dashboard_simulator' }),
          signal: AbortSignal.timeout(4000)
        });
        const depJson = await depRes.json();
        if (!depRes.ok) return sendJson(res, depRes.status, depJson);

        demoStateCache.currentVersion = body.version;
        store.recordDeployMarker(body.version, depJson.deployment?.commitSha);
        consecutiveBreaches = 0;

        // If user deployed healthy version manually, resolve active incident
        if (!depJson.release?.faultType) {
          const active = store.getActiveIncident();
          if (active) {
            const resolved = store.resolveIncident(active.id, `Manually deployed healthy release ${body.version}`);
            broadcast('incident', { incident: resolved, created: false });
          }
        }
        return sendJson(res, 200, depJson);
      }

      if (pathname === '/api/demo/traffic' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const trRes = await fetch(`${demoAppUrl}/admin/traffic`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(4000)
        });
        const trJson = await trRes.json();
        return sendJson(res, trRes.status, trJson);
      }

      if (pathname.startsWith('/api/incidents/') && pathname.endsWith('/rollback') && req.method === 'POST') {
        const id = pathname.split('/')[3];
        const body = await readJsonBody(req);
        const result = await performRollback(id, body.targetVersion || 'v1.4.2-stable');
        if (!result.incident) return sendJson(res, 404, { error: 'Incident not found' });
        return sendJson(res, 200, result);
      }

      if (pathname.startsWith('/api/incidents/') && pathname.endsWith('/resolve') && req.method === 'POST') {
        const id = pathname.split('/')[3];
        const body = await readJsonBody(req);
        const resolved = store.resolveIncident(id, body.note || 'Marked resolved from Command Center');
        if (!resolved) return sendJson(res, 404, { error: 'Incident not found' });
        broadcast('incident', { incident: resolved, created: false });
        return sendJson(res, 200, { incident: resolved });
      }

      if (pathname.startsWith('/api/incidents/') && pathname.endsWith('/reanalyze') && req.method === 'POST') {
        const id = pathname.split('/')[3];
        const existing = store.incidents.find((i) => i.id === id);
        if (!existing) return sendJson(res, 404, { error: 'Incident not found' });

        const gitContext = await collectGitDeploymentContext({ demoAppUrl });
        const [metricsContext, logsContext] = await Promise.all([
          collectPrometheusContext({ prometheusUrl, historyBuffer: store.history }),
          collectLokiLogs({
            lokiUrl,
            demoAppUrl,
            version: existing.version,
            since: gitContext.deployedAt
          })
        ]);
        const analysisResult = await analyzeIncident({
          alert: { alertname: existing.alertName, summary: existing.analysis?.title },
          metricsContext,
          logsContext,
          gitContext,
          geminiApiKey: config.geminiApiKey
        });
        const updated = store.updateIncidentAnalysis(id, analysisResult);
        broadcast('incident', { incident: updated, created: false });
        return sendJson(res, 200, { incident: updated });
      }

      if (pathname === '/api/settings' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (typeof body.geminiApiKey === 'string') {
          config.geminiApiKey = body.geminiApiKey.trim();
        }
        if (typeof body.autoRollback === 'boolean') {
          config.autoRollback = body.autoRollback;
        }
        if (typeof body.sloTarget === 'number' && body.sloTarget >= 90 && body.sloTarget <= 99.99) {
          config.sloTarget = body.sloTarget;
          store.sloTarget = body.sloTarget;
        }
        return sendJson(res, 200, {
          geminiConfigured: Boolean(config.geminiApiKey),
          autoRollback: config.autoRollback,
          sloTarget: config.sloTarget
        });
      }

      if (pathname === '/api/postmortems' && req.method === 'GET') {
        return sendJson(res, 200, { postmortems: store.listPostMortems() });
      }

      if (pathname.startsWith('/api/postmortems/') && req.method === 'GET') {
        const filename = decodeURIComponent(pathname.replace('/api/postmortems/', ''));
        const content = store.readPostMortem(filename);
        if (content === null) return sendJson(res, 404, { error: 'Post-mortem not found' });
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `inline; filename="${path.basename(filename)}"`
        });
        res.end(content);
        return;
      }

      if (req.method === 'GET' && serveStatic(res, pathname)) {
        return;
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, err.statusCode || 500, { error: err.message });
    }
  });

  return {
    server,
    store,
    runTriagePipeline,
    pollTelemetryTick,
    stop: () => {
      if (pollTimer) clearInterval(pollTimer);
      for (const res of sseClients) res.end();
      sseClients.clear();
      return new Promise((resolve) => server.close(resolve));
    }
  };
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  const port = Number(process.env.PORT || 4000);
  const instance = createTriageServer({ port });
  instance.server.listen(port, () => {
    console.log(`AI Incident Commander UI & API listening on http://localhost:${port}`);
  });
}
