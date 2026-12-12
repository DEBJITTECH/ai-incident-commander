import fs from 'node:fs';
import path from 'node:path';
import { buildPostMortemMarkdown } from './analyzer.js';

export class IncidentStore {
  constructor({ postmortemsDir, sloTarget = 99.9 }) {
    this.postmortemsDir = postmortemsDir;
    this.sloTarget = sloTarget;
    this.incidents = [];
    this.history = []; // time-series snapshots
    this.deployMarkers = [];
    this.totalRequests = 0;
    this.totalErrors = 0;
    this.lastDeployTimestamp = Date.now() - 60_000;
    fs.mkdirSync(this.postmortemsDir, { recursive: true });
  }

  recordSample(sample, currentVersion) {
    const point = {
      ...sample,
      version: currentVersion
    };
    this.history.push(point);
    if (this.history.length > 180) {
      this.history.shift();
    }
    this.totalRequests += sample.deltaTotal || 0;
    this.totalErrors += sample.deltaErrors || 0;
    return point;
  }

  recordDeployMarker(version, commitSha) {
    this.lastDeployTimestamp = Date.now();
    this.deployMarkers.push({
      timestamp: new Date().toISOString(),
      version,
      commitSha
    });
    if (this.deployMarkers.length > 40) this.deployMarkers.shift();
  }

  getActiveIncident() {
    return this.incidents.find((inc) => inc.status === 'TRIAGED') || null;
  }

  createOrUpdateIncident({ alert, version, analysisResult, metricsSnapshot, logsSample, gitContext }) {
    const existing = this.getActiveIncident();
    const now = new Date();

    if (existing && existing.version === version) {
      existing.metricsSnapshot = metricsSnapshot;
      existing.logsSample = logsSample;
      return { incident: existing, created: false };
    }

    // Close out any prior active incident on a different version so it doesn't stay orphaned
    if (existing && existing.version !== version) {
      this.resolveIncident(existing.id, `Superseded by new deployment ${version}`);
    }

    const mttdSeconds = Math.max(
      4,
      Math.min(120, Math.round((now.getTime() - this.lastDeployTimestamp) / 1000))
    );

    const id = `INC-${String(this.incidents.length + 1).padStart(4, '0')}`;
    const incident = {
      id,
      alertName: alert.alertname || 'ServiceDegradation',
      severity: analysisResult.analysis.severity || 'P1',
      status: 'TRIAGED',
      version,
      detectedAt: now.toISOString(),
      detectedAtMs: now.getTime(),
      resolvedAt: null,
      mttdSeconds,
      mttrSeconds: null,
      engineUsed: analysisResult.engineUsed,
      engineLabel: analysisResult.engineLabel,
      fallbackReason: analysisResult.fallbackReason,
      analysis: analysisResult.analysis,
      metricsSnapshot,
      logsSample: (logsSample || []).slice(-12),
      commitDiff: gitContext?.commitDiff || '',
      recentDeploys: gitContext?.recentDeploys || [],
      timeline: [
        {
          timestamp: new Date(this.lastDeployTimestamp).toISOString(),
          event: `Deployment of ${version} (${gitContext?.latestDeploy?.commitSha || 'head'}) started`
        },
        {
          timestamp: now.toISOString(),
          event: `Alert "${alert.alertname || 'ServiceDegradation'}" fired (MTTD: ${mttdSeconds}s)`
        },
        {
          timestamp: now.toISOString(),
          event: `AI Triage completed via ${analysisResult.engineLabel} (${analysisResult.analysis.confidence}% confidence)`
        }
      ],
      postMortemFile: null,
      postMortemMarkdown: ''
    };

    incident.postMortemMarkdown = buildPostMortemMarkdown(incident);
    this.incidents.unshift(incident);
    this.savePostMortem(incident);
    return { incident, created: true };
  }

  resolveIncident(id, resolutionNote = 'Automated rollback to v1.4.2-stable completed') {
    const incident = this.incidents.find((inc) => inc.id === id);
    if (!incident) return null;
    if (incident.status === 'RESOLVED') return incident;

    const now = new Date();
    incident.status = 'RESOLVED';
    incident.resolvedAt = now.toISOString();
    incident.mttrSeconds = Math.max(3, Math.round((now.getTime() - incident.detectedAtMs) / 1000));
    incident.timeline.push({
      timestamp: now.toISOString(),
      event: `${resolutionNote} (MTTR: ${incident.mttrSeconds}s)`
    });
    incident.postMortemMarkdown = buildPostMortemMarkdown(incident);
    this.savePostMortem(incident);
    return incident;
  }

  updateIncidentAnalysis(id, analysisResult) {
    const incident = this.incidents.find((inc) => inc.id === id);
    if (!incident) return null;

    incident.analysis = analysisResult.analysis;
    incident.severity = analysisResult.analysis.severity || incident.severity;
    incident.engineUsed = analysisResult.engineUsed;
    incident.engineLabel = analysisResult.engineLabel;
    incident.fallbackReason = analysisResult.fallbackReason;
    incident.timeline.push({
      timestamp: new Date().toISOString(),
      event: `Re-analyzed via ${analysisResult.engineLabel} (${analysisResult.analysis.confidence}% confidence)`
    });
    incident.postMortemMarkdown = buildPostMortemMarkdown(incident);
    this.savePostMortem(incident);
    return incident;
  }

  savePostMortem(incident) {
    const filename = `${incident.id}_${incident.version.replace(/[^a-zA-Z0-9.-]/g, '_')}.md`;
    const fullPath = path.join(this.postmortemsDir, filename);
    fs.writeFileSync(fullPath, incident.postMortemMarkdown, 'utf8');
    incident.postMortemFile = filename;
    return filename;
  }

  listPostMortems() {
    if (!fs.existsSync(this.postmortemsDir)) return [];
    return fs
      .readdirSync(this.postmortemsDir)
      .filter((f) => f.endsWith('.md'))
      .sort()
      .reverse()
      .map((filename) => {
        const stat = fs.statSync(path.join(this.postmortemsDir, filename));
        return {
          filename,
          sizeBytes: stat.size,
          updatedAt: stat.mtime.toISOString()
        };
      });
  }

  readPostMortem(filename) {
    const safeName = path.basename(filename);
    const fullPath = path.join(this.postmortemsDir, safeName);
    if (!fs.existsSync(fullPath)) return null;
    return fs.readFileSync(fullPath, 'utf8');
  }

  computeKpis() {
    const latest = this.history[this.history.length - 1] || {
      rps: 0,
      errorRatePct: 0,
      p95LatencyMs: 0,
      dbPoolPct: 12,
      memoryPct: 28,
      eventLoopLagMs: 4,
      queueDepth: 2,
      routes: {}
    };

    const availabilityPct =
      this.totalRequests > 0
        ? Number((((this.totalRequests - this.totalErrors) / this.totalRequests) * 100).toFixed(2))
        : 100;

    // Error budget math: e.g. 99.9% SLO allows 0.1% errors; compute burn against window
    const allowedErrorFraction = Math.max(0.0001, (100 - this.sloTarget) / 100);
    const actualErrorFraction = this.totalRequests > 0 ? this.totalErrors / this.totalRequests : 0;
    const budgetConsumedPct = Math.min(100, (actualErrorFraction / allowedErrorFraction) * 100);
    const errorBudgetRemainingPct = Number(Math.max(0, 100 - budgetConsumedPct).toFixed(1));

    const resolved = this.incidents.filter((i) => i.status === 'RESOLVED');
    const avgMttdSec = this.incidents.length
      ? Math.round(this.incidents.reduce((acc, i) => acc + (i.mttdSeconds || 0), 0) / this.incidents.length)
      : 12;
    const avgMttrSec = resolved.length
      ? Math.round(resolved.reduce((acc, i) => acc + (i.mttrSeconds || 0), 0) / resolved.length)
      : 0;

    const activeIncident = this.getActiveIncident();

    // Service topology health
    const payErr = latest.routes?.['/api/payments']?.errorRatePct || 0;
    const ordErr = latest.routes?.['/api/orders']?.errorRatePct || 0;
    const invErr = latest.routes?.['/api/inventory']?.errorRatePct || 0;
    const payLat = latest.routes?.['/api/payments']?.p95Ms || 0;

    const statusFrom = (errPct, latMs = 0) => {
      if (errPct >= 15 || latMs >= 900) return 'critical';
      if (errPct >= 2 || latMs >= 350) return 'degraded';
      return 'healthy';
    };

    const topology = [
      {
        id: 'gateway',
        label: 'API Gateway',
        metric: `${latest.rps} req/s`,
        status: statusFrom(latest.errorRatePct, latest.p95LatencyMs)
      },
      {
        id: 'orders',
        label: 'Orders Service',
        route: '/api/orders',
        metric: `${latest.routes?.['/api/orders']?.p95Ms || 0}ms · ${ordErr}% err`,
        status: statusFrom(ordErr, latest.routes?.['/api/orders']?.p95Ms || 0)
      },
      {
        id: 'payments',
        label: 'Payments API',
        route: '/api/payments',
        metric: `${payLat}ms · ${payErr}% err`,
        status: statusFrom(payErr, payLat)
      },
      {
        id: 'inventory',
        label: 'Inventory Cache',
        route: '/api/inventory',
        metric: `${latest.memoryPct}% RSS`,
        status: latest.memoryPct >= 75 ? 'critical' : statusFrom(invErr, latest.routes?.['/api/inventory']?.p95Ms || 0)
      },
      {
        id: 'postgres',
        label: 'PostgreSQL Pool',
        metric: `${latest.dbPoolPct}% active`,
        status: latest.dbPoolPct >= 80 ? 'critical' : latest.dbPoolPct >= 55 ? 'degraded' : 'healthy'
      },
      {
        id: 'fraud',
        label: 'Fraud ML Scorer',
        metric: payLat >= 850 ? 'Timeout SLA' : '32ms avg',
        status: payLat >= 850 ? 'critical' : 'healthy'
      }
    ];

    return {
      availabilityPct,
      sloTarget: this.sloTarget,
      errorBudgetRemainingPct,
      errorRatePct: latest.errorRatePct,
      p95LatencyMs: latest.p95LatencyMs,
      rps: latest.rps,
      dbPoolPct: latest.dbPoolPct,
      memoryPct: latest.memoryPct,
      memoryMb: latest.memoryMb || 148,
      eventLoopLagMs: latest.eventLoopLagMs,
      queueDepth: latest.queueDepth,
      avgMttdSec,
      avgMttrSec,
      activeIncidentCount: activeIncident ? 1 : 0,
      resolvedCount: resolved.length,
      totalRequests: this.totalRequests,
      totalErrors: this.totalErrors,
      routes: latest.routes,
      topology
    };
  }
}
