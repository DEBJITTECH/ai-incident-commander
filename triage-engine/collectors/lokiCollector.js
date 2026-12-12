/**
 * Collects correlated error/warning logs from Grafana Loki HTTP API if configured,
 * or directly from the FaultLab demo service log stream.
 */
export async function collectLokiLogs({ lokiUrl, demoAppUrl, version, since }) {
  if (lokiUrl) {
    try {
      const endNs = BigInt(Date.now()) * 1_000_000n;
      const startNs = endNs - BigInt(10 * 60 * 1000) * 1_000_000n;
      const query = encodeURIComponent('{service="faultlab-api"} |= "ERROR"');
      const res = await fetch(
        `${lokiUrl.replace(/\/$/, '')}/loki/api/v1/query_range?query=${query}&start=${startNs}&end=${endNs}&limit=40`,
        { signal: AbortSignal.timeout(2500) }
      );
      if (res.ok) {
        const json = await res.json();
        const entries = [];
        for (const stream of json?.data?.result || []) {
          for (const [ts, line] of stream.values || []) {
            const timestamp = new Date(Number(BigInt(ts) / 1_000_000n)).toISOString();
            if (since && timestamp < since) continue;
            entries.push({
              timestamp,
              level: 'ERROR',
              message: line
            });
          }
        }
        if (entries.length) {
          return { source: 'loki_api', logs: entries.slice(-30) };
        }
      }
    } catch {
      // Fall back to demo-app admin logs
    }
  }

  try {
    const params = new URLSearchParams({ limit: '40', level: 'ERROR' });
    if (version && version !== 'unknown') params.set('version', version);
    if (since) params.set('since', since);
    const res = await fetch(`${demoAppUrl.replace(/\/$/, '')}/admin/logs?${params.toString()}`, {
      signal: AbortSignal.timeout(2500)
    });
    if (res.ok) {
      const json = await res.json();
      return { source: 'demo_app_stream', logs: json.logs || [] };
    }
  } catch {
    // Return empty logs on connection error
  }

  return { source: 'unavailable', logs: [] };
}
