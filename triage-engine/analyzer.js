/**
 * AI Incident Commander Analyzer:
 * Calls Google Gemini API when an API key is configured, and falls back
 * cleanly to a deterministic 3-signal correlation engine when offline.
 */

const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

function buildPrompt({ alert, metricsContext, logsContext, gitContext }) {
  const sampleLogs = (logsContext.logs || [])
    .slice(-10)
    .map((l) => `[${l.timestamp}] ${l.level} ${l.route || ''} ${l.message}`)
    .join('\n');

  return `You are a Principal Site Reliability Engineer (Incident Commander).
Analyze this production alert using the 3 observability signals below and return ONLY valid JSON matching the schema.

ALERT:
${JSON.stringify(alert, null, 2)}

METRICS SUMMARY (Prometheus):
${JSON.stringify(metricsContext.summary, null, 2)}

RECENT ERROR LOGS (Loki):
${sampleLogs || 'No error logs captured.'}

RECENT DEPLOYMENT & GIT DIFF:
Version: ${gitContext.currentVersion}
Latest Deploy: ${JSON.stringify(gitContext.latestDeploy)}
Diff:
${gitContext.commitDiff || 'No diff available.'}

Required JSON schema:
{
  "title": "Concise incident title",
  "severity": "P1" | "P2" | "P3",
  "rootCause": "Clear technical explanation linking the commit diff, log error, and metric anomaly",
  "confidence": 0-100,
  "suspectedCommit": "commitSha + author + version",
  "blastRadius": "Which routes/users/services are impacted",
  "evidenceChain": ["signal 1", "signal 2", "signal 3"],
  "remediationSteps": ["step 1", "step 2", "step 3"],
  "rollbackTarget": "v1.4.2-stable",
  "rollbackCommand": "docker compose up -d --no-deps demo-app # or rollback API to v1.4.2-stable",
  "actionItems": ["preventive action 1", "preventive action 2"]
}`;
}

async function callGeminiApi({ apiKey, model, prompt }) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(12000),
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json'
      }
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gemini API HTTP ${res.status}: ${errText.slice(0, 180)}`);
  }

  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) {
    throw new Error('Gemini API returned empty content');
  }

  const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  return JSON.parse(cleaned);
}

function normalizeAnalysis(raw, fallback) {
  const sev = ['P1', 'P2', 'P3'].includes(raw?.severity) ? raw.severity : fallback.severity;
  const confNum = Number(raw?.confidence);
  const confidence = Number.isFinite(confNum)
    ? Math.max(0, Math.min(100, Math.round(confNum)))
    : fallback.confidence;
  const asList = (val, fb) =>
    Array.isArray(val) && val.length ? val.map((x) => String(x)) : fb;

  return {
    title: String(raw?.title || fallback.title),
    severity: sev,
    rootCause: String(raw?.rootCause || fallback.rootCause),
    confidence,
    suspectedCommit: String(raw?.suspectedCommit || fallback.suspectedCommit),
    blastRadius: String(raw?.blastRadius || fallback.blastRadius),
    evidenceChain: asList(raw?.evidenceChain, fallback.evidenceChain),
    remediationSteps: asList(raw?.remediationSteps, fallback.remediationSteps),
    rollbackTarget: String(raw?.rollbackTarget || fallback.rollbackTarget),
    rollbackCommand: String(raw?.rollbackCommand || fallback.rollbackCommand),
    actionItems: asList(raw?.actionItems, fallback.actionItems)
  };
}

function runHeuristicCorrelation({ alert, metricsContext, logsContext, gitContext }) {
  const logs = logsContext.logs || [];
  const logText = logs.map((l) => `${l.message} ${l.stack || ''}`).join('\n');
  const summary = metricsContext.summary || {};
  const deploy = gitContext.latestDeploy || {};
  const rollbackTarget = gitContext.lastHealthyVersion || deploy.lastHealthyVersion || 'v1.4.2-stable';
  const suspectedCommit = deploy.commitSha
    ? `${deploy.commitSha} (${deploy.author || 'unknown'}) — ${gitContext.currentVersion}`
    : gitContext.currentVersion;

  let title = alert.summary || 'Production Service Degradation Detected';
  let severity = summary.peakErrorRatePct >= 15 || summary.peakP95LatencyMs >= 1000 ? 'P1' : 'P2';
  let rootCause = `Metrics anomaly observed after deploying ${gitContext.currentVersion}.`;
  let confidence = 84;
  let blastRadius = 'Checkout & Order API endpoints';
  let remediationSteps = [
    `Rollback faultlab-api from ${gitContext.currentVersion} to ${rollbackTarget}`,
    'Verify 5xx error rate drops below 0.5% and p95 latency returns under 100ms',
    'Add regression test covering the failing edge case before redeploying'
  ];
  let actionItems = [
    'Enforce canary rollout with automated 5xx abort gate in CI/CD',
    'Add synthetic smoke test in staging prior to production promotion'
  ];

  if (/Cannot read properties of undefined.*currency/i.test(logText)) {
    title = 'Payments API 500 Spike from Unhandled Null Currency Access';
    severity = 'P1';
    confidence = 96;
    rootCause = `Commit ${deploy.commitSha || 'e7c83b4'} in ${gitContext.currentVersion} removed optional chaining on order.paymentMeta.currency. Guest checkouts missing paymentMeta throw a TypeError on /api/payments, cascading into /api/orders 502 errors.`;
    blastRadius = '/api/payments (primary) and /api/orders (downstream cascade)';
    remediationSteps = [
      `Immediately rollback deployment to ${rollbackTarget} to restore safe currency fallback`,
      'Validate guest checkout payload contract in payments unit tests',
      'Enable strict TypeScript/Zod schema validation on /api/payments ingress'
    ];
    actionItems = [
      'Add contract tests for guest checkout payloads without paymentMeta',
      'Gate production deploys behind canary error-rate SLO check (<1%)'
    ];
  } else if (/PoolExhaustedError|pg-pool/i.test(logText) || summary.peakDbPoolPct >= 80) {
    title = 'PostgreSQL Connection Pool Exhaustion Causing 503 Outage';
    severity = 'P1';
    confidence = 94;
    rootCause = `Commit ${deploy.commitSha || '3f91d02'} in ${gitContext.currentVersion} acquires a pg-pool client before cart validation and returns early without calling client.release(). Active DB connections climbed to ${summary.peakDbPoolPct}%, starving /api/orders and /api/payments.`;
    blastRadius = 'All database-backed routes (/api/orders, /api/payments) and Postgres pool';
    remediationSteps = [
      `Rollback immediately to ${rollbackTarget} to restore try/finally client.release() handling`,
      'Reset idle leaked connections on PostgreSQL pool if saturation persists',
      'Configure ESLint rule or pool-lease wrapper to enforce connection release'
    ];
    actionItems = [
      'Adopt scoped transaction helper instead of manual pool.connect() calls',
      'Add DB pool saturation alert threshold at 75% (warning) and 85% (critical)'
    ];
  } else if (/UpstreamTimeoutError|fraud-service/i.test(logText) || summary.peakP95LatencyMs >= 900) {
    title = 'Synchronous Fraud-Service Blocking Causing p95 Latency & 504 Timeouts';
    severity = 'P1';
    confidence = 92;
    rootCause = `Commit ${deploy.commitSha || 'b52a90e'} in ${gitContext.currentVersion} switched fraud verification to a synchronous blocking call with 4 retries and a 4000ms timeout, pushing p95 latency to ${summary.peakP95LatencyMs}ms and triggering 504 gateway timeouts.`;
    blastRadius = '/api/orders and /api/payments checkout latency & thread pool queue';
    remediationSteps = [
      `Rollback to ${rollbackTarget} to restore async 180ms timeout budget`,
      'Wrap external fraud-service calls in a circuit breaker with fail-open fallback',
      'Decouple deep ML scoring into an async background queue'
    ];
    actionItems = [
      'Enforce strict outbound HTTP timeout budgets (<250ms) across all services',
      'Add latency SLO canary gate (abort if p95 > 300ms)'
    ];
  } else if (/HeapMemoryWarning|Allocation failed|memory/i.test(logText) || summary.peakMemoryPct >= 80) {
    title = 'Unbounded In-Memory Cache Leak Triggering GC Stalls & 503s';
    severity = 'P1';
    confidence = 93;
    rootCause = `Commit ${deploy.commitSha || 'c18e44f'} in ${gitContext.currentVersion} replaced the bounded LRU cache with an unbounded Map storing 64KB buffers per read. Memory RSS hit ${summary.peakMemoryPct}% of the 512MB limit, causing severe GC pauses.`;
    blastRadius = '/api/inventory reads and overall Node.js event-loop responsiveness';
    remediationSteps = [
      `Rollback to ${rollbackTarget} to restore bounded 500-entry LRU cache`,
      'Monitor RSS memory & event-loop lag stabilization below 40% / 15ms',
      'Move shared catalog caching out-of-process to Redis'
    ];
    actionItems = [
      'Add automated soak/memory-growth check in pre-prod load test stage',
      'Set container memory alert at 75% RSS with heap snapshot capture'
    ];
  }

  const evidenceChain = [
    `Prometheus: Peak error rate ${summary.peakErrorRatePct ?? 0}%, p95 latency ${summary.peakP95LatencyMs ?? 0}ms, DB pool ${summary.peakDbPoolPct ?? 0}%, Memory ${summary.peakMemoryPct ?? 0}%`,
    logs.length
      ? `Loki Logs: ${logs.length} error events captured (latest: "${logs[logs.length - 1]?.message?.slice(0, 90)}")`
      : 'Loki Logs: Elevated anomaly correlation window captured',
    `Git Deploy: ${suspectedCommit} — ${gitContext.commitSummary || deploy.message || 'Recent deployment change'}`
  ];

  return {
    title,
    severity,
    rootCause,
    confidence,
    suspectedCommit,
    blastRadius,
    evidenceChain,
    remediationSteps,
    rollbackTarget,
    rollbackCommand: `curl -X POST http://localhost:4001/admin/deploy -H "Content-Type: application/json" -d '{"version":"${rollbackTarget}"}'`,
    actionItems
  };
}

export function buildPostMortemMarkdown(incident) {
  const analysis = incident.analysis || {};
  const metrics = incident.metricsSnapshot || {};
  const timelineRows = (incident.timeline || [])
    .map((e) => `- **${e.timestamp}** — ${e.event}`)
    .join('\n');

  const evidenceList = (analysis.evidenceChain || []).map((e) => `- ${e}`).join('\n');
  const actionList = (analysis.actionItems || []).map((a) => `- [ ] ${a}`).join('\n');

  return `# Incident Post-Mortem: ${analysis.title || incident.alertName}

| Field | Value |
| --- | --- |
| **Incident ID** | \`${incident.id}\` |
| **Severity** | **${incident.severity}** |
| **Status** | ${incident.status} |
| **Detected At** | ${incident.detectedAt} |
| **Resolved At** | ${incident.resolvedAt || 'In Progress'} |
| **MTTD** | ${incident.mttdSeconds ?? 0}s |
| **MTTR** | ${incident.mttrSeconds != null ? `${incident.mttrSeconds}s` : 'Active'} |
| **Analysis Engine** | ${incident.engineLabel || 'Heuristic Correlation'} |
| **Suspected Release** | \`${analysis.suspectedCommit || incident.version}\` |

## 1. Executive Summary
${analysis.rootCause || 'Root cause analysis pending.'}

**Blast Radius:** ${analysis.blastRadius || 'API endpoints'}

## 2. Quantitative Impact (Prometheus Snapshot)
- **Peak 5xx Error Rate:** ${metrics.peakErrorRatePct ?? 0}%
- **Peak p95 Latency:** ${metrics.peakP95LatencyMs ?? 0} ms
- **Peak DB Pool Utilization:** ${metrics.peakDbPoolPct ?? 0}%
- **Peak Memory RSS Utilization:** ${metrics.peakMemoryPct ?? 0}%

## 3. Correlated 3-Signal Evidence
${evidenceList || '- Signals captured during incident window.'}

## 4. Incident Timeline
${timelineRows}

## 5. Remediation & Resolution
${(analysis.remediationSteps || []).map((s, i) => `${i + 1}. ${s}`).join('\n')}

## 6. Preventive Action Items
${actionList || '- [ ] Add regression tests and canary verification gate.'}
`;
}

export async function analyzeIncident({ alert, metricsContext, logsContext, gitContext, geminiApiKey }) {
  const fallback = runHeuristicCorrelation({ alert, metricsContext, logsContext, gitContext });
  let analysis = fallback;
  let engineUsed = 'heuristic';
  let engineLabel = 'Deterministic 3-Signal Engine (Offline Fallback)';
  let fallbackReason = null;

  if (geminiApiKey && geminiApiKey.trim()) {
    try {
      const prompt = buildPrompt({ alert, metricsContext, logsContext, gitContext });
      const rawGemini = await callGeminiApi({
        apiKey: geminiApiKey.trim(),
        model: DEFAULT_GEMINI_MODEL,
        prompt
      });
      analysis = normalizeAnalysis(rawGemini, fallback);
      engineUsed = 'gemini';
      engineLabel = `Google Gemini (${DEFAULT_GEMINI_MODEL})`;
    } catch (err) {
      fallbackReason = err.message;
      analysis = fallback;
    }
  } else {
    fallbackReason = 'No GEMINI_API_KEY configured';
  }

  return {
    analysis,
    engineUsed,
    engineLabel,
    fallbackReason
  };
}
