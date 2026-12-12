/**
 * Parses Prometheus text exposition format into structured samples and computes
 * interpolated histogram quantiles (matching PromQL histogram_quantile logic).
 */

function parseLabels(rawLabels) {
  const labels = {};
  if (!rawLabels) return labels;
  const regex = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"\\])*)"/g;
  let match;
  while ((match = regex.exec(rawLabels)) !== null) {
    labels[match[1]] = match[2].replace(/\\"/g, '"');
  }
  return labels;
}

export function parsePrometheusText(text) {
  const metrics = {};
  const lines = String(text || '').split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+([-+]?(?:\d*\.?\d+(?:[eE][-+]?\d+)?|NaN|[+-]?Inf))/.exec(
      trimmed
    );
    if (!match) continue;

    const [, name, rawLabels, rawValue] = match;
    const value = Number(rawValue);
    if (!metrics[name]) metrics[name] = [];
    metrics[name].push({
      labels: parseLabels(rawLabels),
      value: Number.isFinite(value) ? value : 0
    });
  }

  return metrics;
}

export function interpolateQuantile(quantile, buckets) {
  if (!buckets.length) return 0;
  const sorted = [...buckets].sort((a, b) => a.le - b.le);
  const total = sorted[sorted.length - 1].count;
  if (total <= 0) return 0;

  const target = quantile * total;
  let prevLe = 0;
  let prevCount = 0;

  for (const bucket of sorted) {
    if (!Number.isFinite(bucket.le)) {
      return prevLe > 0 ? prevLe : 0;
    }
    if (bucket.count >= target) {
      const deltaCount = bucket.count - prevCount;
      if (deltaCount <= 0) return bucket.le;
      const fraction = (target - prevCount) / deltaCount;
      return prevLe + (bucket.le - prevLe) * fraction;
    }
    prevLe = bucket.le;
    prevCount = bucket.count;
  }

  return prevLe;
}

export function computeDeltaSnapshot(prevParsed, currParsed, elapsedSec) {
  const safeElapsed = Math.max(0.5, elapsedSec || 2);

  const sumRequests = (parsed, filterFn) => {
    const samples = parsed?.http_requests_total || [];
    let total = 0;
    for (const s of samples) {
      if (!filterFn || filterFn(s.labels)) total += s.value;
    }
    return total;
  };

  const currTotal = sumRequests(currParsed);
  const prevTotal = sumRequests(prevParsed);
  const deltaTotal = Math.max(0, currTotal - prevTotal);

  const isError = (l) => Number(l.status) >= 500;
  const currErr = sumRequests(currParsed, isError);
  const prevErr = sumRequests(prevParsed, isError);
  const deltaErr = Math.max(0, currErr - prevErr);

  const rps = Number((deltaTotal / safeElapsed).toFixed(2));
  const errorRatePct = deltaTotal > 0 ? Number(((deltaErr / deltaTotal) * 100).toFixed(2)) : 0;

  // Per-route breakdown
  const routes = ['/api/orders', '/api/payments', '/api/inventory'];
  const routeStats = {};

  for (const route of routes) {
    const rCurr = sumRequests(currParsed, (l) => l.route === route);
    const rPrev = sumRequests(prevParsed, (l) => l.route === route);
    const rDelta = Math.max(0, rCurr - rPrev);

    const eCurr = sumRequests(currParsed, (l) => l.route === route && isError(l));
    const ePrev = sumRequests(prevParsed, (l) => l.route === route && isError(l));
    const eDelta = Math.max(0, eCurr - ePrev);

    const bucketDelta = new Map();
    for (const s of currParsed?.http_request_duration_seconds_bucket || []) {
      if (s.labels.route === route) {
        const le = s.labels.le === '+Inf' ? Infinity : Number(s.labels.le);
        bucketDelta.set(le, (bucketDelta.get(le) || 0) + s.value);
      }
    }
    for (const s of prevParsed?.http_request_duration_seconds_bucket || []) {
      if (s.labels.route === route) {
        const le = s.labels.le === '+Inf' ? Infinity : Number(s.labels.le);
        bucketDelta.set(le, Math.max(0, (bucketDelta.get(le) || 0) - s.value));
      }
    }
    const buckets = Array.from(bucketDelta.entries()).map(([le, count]) => ({ le, count }));
    const p95Ms = Math.round(interpolateQuantile(0.95, buckets) * 1000);

    routeStats[route] = {
      rps: Number((rDelta / safeElapsed).toFixed(2)),
      requests: rDelta,
      errors: eDelta,
      errorRatePct: rDelta > 0 ? Number(((eDelta / rDelta) * 100).toFixed(2)) : 0,
      p95Ms
    };
  }

  // Overall p95 across all routes
  const overallBucketsMap = new Map();
  for (const s of currParsed?.http_request_duration_seconds_bucket || []) {
    const le = s.labels.le === '+Inf' ? Infinity : Number(s.labels.le);
    overallBucketsMap.set(le, (overallBucketsMap.get(le) || 0) + s.value);
  }
  for (const s of prevParsed?.http_request_duration_seconds_bucket || []) {
    const le = s.labels.le === '+Inf' ? Infinity : Number(s.labels.le);
    overallBucketsMap.set(le, Math.max(0, (overallBucketsMap.get(le) || 0) - s.value));
  }
  const overallBuckets = Array.from(overallBucketsMap.entries()).map(([le, count]) => ({ le, count }));
  const p95LatencyMs = Math.round(interpolateQuantile(0.95, overallBuckets) * 1000);

  const gaugeVal = (name, fallback = 0) => currParsed?.[name]?.[0]?.value ?? fallback;
  const activeDb = gaugeVal('active_db_connections', 0);
  const maxDb = Math.max(1, gaugeVal('db_pool_max_connections', 100));
  const memBytes = gaugeVal('process_resident_memory_bytes', 0);
  const memLimit = Math.max(1, gaugeVal('container_memory_limit_bytes', 512 * 1024 * 1024));
  const eventLoopLagMs = Number((gaugeVal('nodejs_eventloop_lag_seconds', 0) * 1000).toFixed(2));
  const queueDepth = gaugeVal('job_queue_depth', 0);

  return {
    timestamp: new Date().toISOString(),
    rps,
    deltaTotal,
    deltaErrors: deltaErr,
    errorRatePct,
    p95LatencyMs,
    dbPoolPct: Math.round((activeDb / maxDb) * 100),
    activeDbConnections: activeDb,
    memoryPct: Math.round((memBytes / memLimit) * 100),
    memoryMb: Math.round(memBytes / (1024 * 1024)),
    eventLoopLagMs,
    queueDepth,
    routes: routeStats
  };
}
