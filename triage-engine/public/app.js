const state = {
  history: [],
  deployMarkers: [],
  incidents: [],
  selectedIncidentId: null,
  activeIncidentObj: null,
  checkedRemediation: {},
  selectedModalPmFile: null,
  selectedRouteFilter: 'ALL',
  chartFocus: 'all',
  visibleSeries: { errorRate: true, latency: true, rps: true },
  timeWindow: 90,
  logs: [],
  sloTarget: 99.9,
  trafficEnabled: true,
  currentVersion: 'v1.4.2-stable'
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderSparkline(svgId, values, color, maxCap) {
  const svg = $(svgId);
  if (!svg || values.length < 2) return;
  const slice = values.slice(-24);
  const maxVal = Math.max(maxCap || 1, ...slice, 1);
  const w = 120;
  const h = 34;

  const pts = slice.map((v, i) => {
    const x = (i / (slice.length - 1)) * w;
    const y = h - Math.min(1, v / maxVal) * (h - 6) - 3;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  const lineD = `M ${pts.join(' L ')}`;
  const areaD = `${lineD} L ${w},${h} L 0,${h} Z`;
  svg.innerHTML = `
    <path d="${areaD}" fill="${color}" fill-opacity="0.16" />
    <path d="${lineD}" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" />
  `;
}

function setRing(elId, pct, thresholds = [60, 82]) {
  const circle = $(elId);
  if (!circle) return;
  const radius = Number(circle.getAttribute('r'));
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.max(0, Math.min(100, pct));
  circle.style.strokeDasharray = `${circumference}`;
  circle.style.strokeDashoffset = `${circumference * (1 - clamped / 100)}`;

  if (elId !== 'ring-budget' && elId !== 'conf-ring-fg') {
    circle.classList.remove('cyan', 'violet', 'emerald', 'amber', 'crimson');
    if (clamped >= thresholds[1]) circle.classList.add('crimson');
    else if (clamped >= thresholds[0]) circle.classList.add('amber');
    else circle.classList.add(elId === 'ring-db' ? 'cyan' : 'violet');
  }
}

function updateKpis(kpis) {
  if (!kpis) return;

  $('kpi-availability').textContent = `${kpis.availabilityPct.toFixed(2)}%`;
  $('kpi-slo-target').textContent = `Target ${kpis.sloTarget}%`;
  $('kpi-budget-text').textContent = `${kpis.errorBudgetRemainingPct}% budget left`;
  $('kpi-budget-bar').style.width = `${kpis.errorBudgetRemainingPct}%`;
  $('kpi-budget-bar').style.background =
    kpis.errorBudgetRemainingPct < 30
      ? 'linear-gradient(90deg, #f43f5e, #f59e0b)'
      : 'linear-gradient(90deg, #10b981, #22d3ee)';

  $('kpi-error-rate').textContent = `${kpis.errorRatePct.toFixed(2)}%`;
  $('kpi-total-errors').textContent = `${kpis.totalErrors} errors / ${kpis.totalRequests} reqs`;
  const errBadge = $('kpi-err-delta');
  errBadge.className = `kpi-badge ${kpis.errorRatePct >= 8 ? 'err' : kpis.errorRatePct >= 2 ? 'warn' : 'ok'}`;
  errBadge.textContent = kpis.errorRatePct >= 8 ? 'BREACH' : 'Alert ≥ 8%';

  $('kpi-latency').textContent = `${kpis.p95LatencyMs} ms`;
  $('kpi-evloop').textContent = `Event loop lag: ${kpis.eventLoopLagMs}ms`;
  const latBadge = $('kpi-lat-sla');
  latBadge.className = `kpi-badge ${kpis.p95LatencyMs >= 750 ? 'err' : kpis.p95LatencyMs >= 350 ? 'warn' : 'ok'}`;

  $('kpi-rps').textContent = kpis.rps.toFixed(1);
  $('kpi-queue').textContent = `Queue: ${kpis.queueDepth}`;

  $('kpi-mttd').textContent = `${kpis.avgMttdSec}s`;
  $('kpi-mttr').textContent = kpis.avgMttrSec ? `${kpis.avgMttrSec}s` : '--';
  $('kpi-resolved-badge').textContent = `${kpis.resolvedCount} Resolved`;
  $('kpi-active-count').textContent = kpis.activeIncidentCount ? '1 P1 active' : '0 active';

  renderSparkline('spark-error', state.history.map((h) => h.errorRatePct), '#f43f5e', 25);
  renderSparkline('spark-latency', state.history.map((h) => h.p95LatencyMs), '#f59e0b', 1000);
  renderSparkline('spark-rps', state.history.map((h) => h.rps), '#22d3ee', 15);

  setRing('ring-db', kpis.dbPoolPct);
  $('ring-db-val').textContent = `${kpis.dbPoolPct}%`;
  setRing('ring-mem', kpis.memoryPct);
  $('ring-mem-val').textContent = `${kpis.memoryPct}%`;
  setRing('ring-budget', kpis.errorBudgetRemainingPct);
  $('ring-budget-val').textContent = `${kpis.errorBudgetRemainingPct}%`;

  renderTopology(kpis.topology || []);
}

function renderTopology(nodes) {
  const grid = $('topology-grid');
  grid.innerHTML = nodes
    .map((n) => {
      const route = n.route || 'ALL';
      const selected = state.selectedRouteFilter !== 'ALL' && state.selectedRouteFilter === route;
      return `
        <div class="topo-node ${n.status} ${selected ? 'selected' : ''}" data-route="${route}">
          <div class="topo-head">
            <span>${escapeHtml(n.label)}</span>
            <span class="topo-dot"></span>
          </div>
          <div class="topo-metric">${escapeHtml(n.metric)}</div>
        </div>
      `;
    })
    .join('');

  grid.querySelectorAll('.topo-node').forEach((el) => {
    el.addEventListener('click', () => {
      const r = el.dataset.route;
      state.selectedRouteFilter = r && r !== 'ALL' && state.selectedRouteFilter !== r ? r : 'ALL';
      $('log-filter-label').textContent =
        state.selectedRouteFilter === 'ALL' ? 'Showing all routes' : `Filtered to ${state.selectedRouteFilter}`;
      renderTopology(nodes);
      renderLogs();
    });
  });
}

function drawChart() {
  const canvas = $('telemetry-canvas');
  if (!canvas) return;
  const rect = canvas.parentElement.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = rect.width * dpr;
  canvas.height = rect.height * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);

  const w = rect.width;
  const h = rect.height;
  const pad = { top: 18, right: 16, bottom: 26, left: 40 };
  const plotW = w - pad.left - pad.right;
  const plotH = h - pad.top - pad.bottom;

  ctx.clearRect(0, 0, w, h);

  // Grid lines
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.1)';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = pad.top + (plotH * i) / 4;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(w - pad.right, y);
    ctx.stroke();
  }

  const slice = state.history.slice(-state.timeWindow);
  if (slice.length < 2) {
    ctx.fillStyle = '#64748b';
    ctx.font = '12px Inter, sans-serif';
    ctx.fillText('Collecting live Prometheus samples...', pad.left + 12, pad.top + 30);
    return;
  }

  const maxErr = Math.max(25, ...slice.map((d) => d.errorRatePct));
  const maxLat = Math.max(1000, ...slice.map((d) => d.p95LatencyMs));
  const maxRps = Math.max(15, ...slice.map((d) => d.rps));

  const drawSeries = (getter, maxVal, color, fillAlpha) => {
    ctx.beginPath();
    slice.forEach((d, idx) => {
      const x = pad.left + (idx / (slice.length - 1)) * plotW;
      const y = pad.top + plotH - Math.min(1, getter(d) / maxVal) * plotH;
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.2;
    ctx.stroke();

    if (fillAlpha > 0) {
      ctx.lineTo(pad.left + plotW, pad.top + plotH);
      ctx.lineTo(pad.left, pad.top + plotH);
      ctx.closePath();
      ctx.fillStyle = fillAlpha;
      ctx.fill();
    }
  };

  if (state.visibleSeries.rps) {
    drawSeries((d) => d.rps, maxRps, '#22d3ee', 'rgba(34, 211, 238, 0.08)');
  }
  if (state.visibleSeries.latency) {
    drawSeries((d) => d.p95LatencyMs, maxLat, '#f59e0b', 'rgba(245, 158, 11, 0.08)');
  }
  if (state.visibleSeries.errorRate) {
    drawSeries((d) => d.errorRatePct, maxErr, '#f43f5e', 'rgba(244, 63, 94, 0.14)');
  }

  // Draw deploy markers when version changes
  for (let i = 1; i < slice.length; i++) {
    if (slice[i].version !== slice[i - 1].version) {
      const x = pad.left + (i / (slice.length - 1)) * plotW;
      ctx.strokeStyle = 'rgba(167, 139, 250, 0.7)';
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(x, pad.top);
      ctx.lineTo(x, pad.top + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#ddd6fe';
      ctx.font = '10px JetBrains Mono, monospace';
      const label = slice[i].version.split('-')[0];
      const textX = Math.min(x + 4, w - pad.right - 46);
      ctx.fillText(label, textX, pad.top + 11);
    }
  }

  // Dynamic Y-axis labels matching visible series
  ctx.fillStyle = '#64748b';
  ctx.font = '10px JetBrains Mono, monospace';
  const activeCount = Object.values(state.visibleSeries).filter(Boolean).length;
  if (activeCount === 1) {
    let topLbl = '100%';
    let midLbl = '50%';
    let botLbl = '0';
    if (state.visibleSeries.errorRate) {
      topLbl = `${Math.round(maxErr)}%`;
      midLbl = `${Math.round(maxErr / 2)}%`;
      botLbl = '0%';
    } else if (state.visibleSeries.latency) {
      topLbl = `${Math.round(maxLat)}ms`;
      midLbl = `${Math.round(maxLat / 2)}ms`;
      botLbl = '0ms';
    } else if (state.visibleSeries.rps) {
      topLbl = `${Math.round(maxRps)}/s`;
      midLbl = `${Math.round(maxRps / 2)}/s`;
      botLbl = '0/s';
    }
    ctx.fillText(topLbl, 4, pad.top + 6);
    ctx.fillText(midLbl, 4, pad.top + plotH / 2);
    ctx.fillText(botLbl, 4, pad.top + plotH);
  } else {
    ctx.fillText('Peak', 4, pad.top + 6);
    ctx.fillText('50%', 8, pad.top + plotH / 2);
    ctx.fillText('0', 18, pad.top + plotH);
  }

  // Store slice for hover
  canvas._plotMeta = { slice, pad, plotW, plotH };
}

function setupChartHover() {
  const canvas = $('telemetry-canvas');
  const tooltip = $('chart-tooltip');
  canvas.addEventListener('mousemove', (e) => {
    const meta = canvas._plotMeta;
    if (!meta || !meta.slice.length) return;
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const ratio = Math.max(0, Math.min(1, (mx - meta.pad.left) / meta.plotW));
    const idx = Math.round(ratio * (meta.slice.length - 1));
    const pt = meta.slice[idx];
    if (!pt) return;

    tooltip.classList.remove('hidden');
    tooltip.style.left = `${Math.min(rect.width - 190, Math.max(8, mx + 12))}px`;
    tooltip.style.top = '12px';
    tooltip.innerHTML = `
      <div style="color:#94a3b8;margin-bottom:4px;">${new Date(pt.timestamp).toLocaleTimeString()} · ${escapeHtml(pt.version)}</div>
      <div style="color:#f43f5e;">5xx Error: <b>${pt.errorRatePct}%</b></div>
      <div style="color:#f59e0b;">p95 Latency: <b>${pt.p95LatencyMs} ms</b></div>
      <div style="color:#22d3ee;">Throughput: <b>${pt.rps} req/s</b></div>
      <div style="color:#a78bfa;">DB Pool: <b>${pt.dbPoolPct}%</b> · Mem: <b>${pt.memoryPct}%</b></div>
    `;
  });
  canvas.addEventListener('mouseleave', () => tooltip.classList.add('hidden'));
}

function updateTopStatus(activeIncident, currentVersion) {
  const pill = $('global-status-pill');
  const text = $('global-status-text');
  if (activeIncident) {
    pill.className = 'status-pill critical';
    text.textContent = `${activeIncident.severity} INCIDENT · ${currentVersion}`;
  } else {
    pill.className = 'status-pill healthy';
    text.textContent = `SYSTEM HEALTHY · ${currentVersion}`;
  }

  document.querySelectorAll('.dep-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.version === currentVersion);
  });
}

function renderActiveBanner(activeIncident) {
  state.activeIncidentObj = activeIncident || null;
  const banner = $('incident-banner');
  if (!activeIncident) {
    banner.classList.add('hidden');
    return;
  }
  banner.classList.remove('hidden');
  $('banner-sev').textContent = activeIncident.severity;
  $('banner-title').textContent = activeIncident.analysis?.title || activeIncident.alertName;
  $('banner-meta').textContent = `${activeIncident.id} · Triggered on ${activeIncident.version} · MTTD ${activeIncident.mttdSeconds}s`;
  updateMttrStopwatch();
}

function updateMttrStopwatch() {
  const active = state.activeIncidentObj;
  if (!active) return;
  const elapsed = Math.max(0, Math.floor((Date.now() - active.detectedAtMs) / 1000));
  const mins = String(Math.floor(elapsed / 60)).padStart(2, '0');
  const secs = String(elapsed % 60).padStart(2, '0');
  $('live-mttr-timer').textContent = `${mins}:${secs}`;
}

function renderTriageWorkspace(incident) {
  if (!incident) {
    $('triage-empty').classList.remove('hidden');
    $('triage-content').classList.add('hidden');
    $('btn-reanalyze').disabled = true;
    $('btn-mark-resolved').disabled = true;
    $('btn-download-pm').disabled = true;
    return;
  }

  $('triage-empty').classList.add('hidden');
  $('triage-content').classList.remove('hidden');
  $('btn-reanalyze').disabled = false;
  $('btn-mark-resolved').disabled = incident.status === 'RESOLVED';
  $('btn-download-pm').disabled = false;

  const a = incident.analysis || {};
  const conf = Number(a.confidence || 85);
  $('triage-confidence').textContent = `${conf}%`;
  setRing('conf-ring-fg', conf);

  $('triage-sev').textContent = incident.severity;
  const stEl = $('triage-status');
  stEl.textContent = incident.status;
  stEl.className = `tag status ${incident.status === 'RESOLVED' ? 'resolved' : ''}`;
  $('triage-engine').textContent = incident.engineLabel || 'AI Engine';
  $('kpi-ai-mode').textContent = incident.engineUsed === 'gemini' ? 'Gemini AI' : 'Heuristic';

  $('triage-title').textContent = a.title || incident.alertName;
  $('triage-commit').textContent = `Suspected Commit: ${a.suspectedCommit || incident.version}`;
  $('rc-text').textContent = a.rootCause || '';
  $('rc-blast').textContent = a.blastRadius || '';
  $('rollback-cmd').textContent = a.rollbackCommand || '';

  $('remediation-list').innerHTML = (a.remediationSteps || [])
    .map(
      (step, i) => {
        const key = `${incident.id}:${i}`;
        const checked = state.checkedRemediation[key] ? 'checked' : '';
        return `
      <li>
        <input type="checkbox" id="rem-${i}" data-rem-key="${key}" ${checked} />
        <label for="rem-${i}">${escapeHtml(step)}</label>
      </li>
    `;
      }
    )
    .join('');

  $('remediation-list').querySelectorAll('input[type="checkbox"]').forEach((cb) => {
    cb.addEventListener('change', () => {
      state.checkedRemediation[cb.dataset.remKey] = cb.checked;
    });
  });

  $('evidence-list').innerHTML = (a.evidenceChain || [])
    .map((ev) => `<li>${escapeHtml(ev)}</li>`)
    .join('');

  $('timeline-list').innerHTML = (incident.timeline || [])
    .map((t) => `<li><span style="color:#22d3ee;font-family:var(--font-mono)">${new Date(t.timestamp).toLocaleTimeString()}</span> — ${escapeHtml(t.event)}</li>`)
    .join('');

  const diffLines = (incident.commitDiff || 'No diff captured.').split('\n').map((line) => {
    if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="diff-add">${escapeHtml(line)}</span>`;
    if (line.startsWith('-') && !line.startsWith('---')) return `<span class="diff-del">${escapeHtml(line)}</span>`;
    if (line.startsWith('@@') || line.startsWith('---') || line.startsWith('+++')) return `<span class="diff-meta">${escapeHtml(line)}</span>`;
    return `${escapeHtml(line)}\n`;
  });
  $('diff-viewer').innerHTML = diffLines.join('');
  $('pm-viewer').textContent = incident.postMortemMarkdown || '';
}

function renderIncidentHistory() {
  const wrap = $('incident-history-list');
  if (!state.incidents.length) {
    wrap.innerHTML = '<span class="muted">No incidents recorded yet.</span>';
    return;
  }
  wrap.innerHTML = state.incidents
    .slice(0, 8)
    .map(
      (inc) => `
      <button class="hist-pill ${state.selectedIncidentId === inc.id ? 'active' : ''}" data-inc="${inc.id}">
        ${inc.id} · ${inc.severity} · ${inc.status === 'RESOLVED' ? `✓ ${inc.mttrSeconds}s` : 'ACTIVE'}
      </button>
    `
    )
    .join('');

  wrap.querySelectorAll('.hist-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedIncidentId = btn.dataset.inc;
      const found = state.incidents.find((i) => i.id === state.selectedIncidentId);
      renderTriageWorkspace(found);
      renderIncidentHistory();
    });
  });
}

function renderLogs() {
  const level = $('log-level-filter').value;
  const q = $('log-search').value.trim().toLowerCase();
  const filtered = state.logs.filter((l) => {
    if (level !== 'ALL' && l.level !== level) return false;
    if (state.selectedRouteFilter !== 'ALL' && l.route !== state.selectedRouteFilter) return false;
    if (q && !`${l.message} ${l.route}`.toLowerCase().includes(q)) return false;
    return true;
  });

  const consoleEl = $('log-console');
  consoleEl.innerHTML = filtered
    .slice(-40)
    .reverse()
    .map(
      (l) => `
      <div class="log-row ${l.level}">
        <span class="log-ts">${new Date(l.timestamp).toLocaleTimeString()}</span>
        <span class="log-lvl">${l.level}</span>
        <span class="log-route">${escapeHtml(l.route || '-')}</span>
        <span>${escapeHtml(l.message)}</span>
      </div>
    `
    )
    .join('');
}

async function apiPost(url, body = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return res.json();
}

async function loadOverview() {
  const res = await fetch('/api/overview');
  const data = await res.json();
  state.history = data.history || [];
  state.incidents = data.incidents || [];
  state.sloTarget = data.settings?.sloTarget || 99.9;
  state.currentVersion = data.demoState?.currentVersion || 'v1.4.2-stable';
  $('auto-rollback-toggle').checked = Boolean(data.settings?.autoRollback);
  $('gemini-dot').className = data.settings?.geminiConfigured ? 'dot-on' : 'dot-off';
  $('pm-count').textContent = (data.postmortems || []).length;

  const focusInc = data.activeIncident || state.incidents[0] || null;
  if (focusInc && !state.selectedIncidentId) state.selectedIncidentId = focusInc.id;

  updateKpis(data.kpis);
  updateTopStatus(data.activeIncident, state.currentVersion);
  renderActiveBanner(data.activeIncident);
  renderTriageWorkspace(state.incidents.find((i) => i.id === state.selectedIncidentId) || focusInc);
  renderIncidentHistory();
  drawChart();
}

function connectSse() {
  const es = new EventSource('/api/stream');
  es.addEventListener('telemetry', (e) => {
    const payload = JSON.parse(e.data);
    if (payload.latestPoint) {
      state.history.push(payload.latestPoint);
      if (state.history.length > 180) state.history.shift();
    }
    if (payload.logs) {
      state.logs = payload.logs;
      renderLogs();
    }
    state.currentVersion = payload.demoState?.currentVersion || state.currentVersion;
    state.trafficEnabled = payload.demoState?.trafficEnabled ?? state.trafficEnabled;
    $('btn-traffic-toggle').textContent = state.trafficEnabled ? 'Pause Traffic' : 'Resume Traffic';

    updateKpis(payload.kpis);
    updateTopStatus(payload.activeIncident, state.currentVersion);
    renderActiveBanner(payload.activeIncident);
    drawChart();
  });

  es.addEventListener('incident', (e) => {
    try {
      const payload = JSON.parse(e.data);
      if (payload.created && payload.incident?.id) {
        state.selectedIncidentId = payload.incident.id;
      }
    } catch {
      // ignore parse errors
    }
    void loadOverview();
  });
}

function bindEvents() {
  document.querySelectorAll('.dep-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await apiPost('/api/demo/deploy', { version: btn.dataset.version });
      void loadOverview();
    });
  });

  $('btn-burst').addEventListener('click', () => apiPost('/api/demo/traffic', { burst: 45 }));
  $('btn-traffic-toggle').addEventListener('click', () => {
    state.trafficEnabled = !state.trafficEnabled;
    void apiPost('/api/demo/traffic', { enabled: state.trafficEnabled });
    $('btn-traffic-toggle').textContent = state.trafficEnabled ? 'Pause Traffic' : 'Resume Traffic';
  });

  $('btn-banner-rollback').addEventListener('click', async () => {
    const active = state.incidents.find((i) => i.status !== 'RESOLVED');
    if (!active) return;
    await apiPost(`/api/incidents/${active.id}/rollback`, { targetVersion: 'v1.4.2-stable' });
    void loadOverview();
  });

  $('auto-rollback-toggle').addEventListener('change', (e) => {
    void apiPost('/api/settings', { autoRollback: e.target.checked });
  });

  // Interactive KPI card clicks
  document.querySelectorAll('.kpi-card').forEach((card) => {
    card.addEventListener('click', async () => {
      document.querySelectorAll('.kpi-card').forEach((c) => c.classList.remove('active-focus'));
      card.classList.add('active-focus');
      const kpi = card.dataset.kpi;
      if (kpi === 'slo') {
        const targets = [99.5, 99.9, 99.95];
        const next = targets[(targets.indexOf(state.sloTarget) + 1) % targets.length];
        state.sloTarget = next;
        await apiPost('/api/settings', { sloTarget: next });
        void loadOverview();
      } else if (kpi === 'mttd') {
        $('incident-history-list').scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else if (kpi === 'mttr') {
        $('btn-postmortems').click();
      } else if (kpi === 'errorRate' || kpi === 'latency' || kpi === 'rps') {
        const alreadySolo =
          state.visibleSeries[kpi] &&
          Object.entries(state.visibleSeries).every(([k, v]) => (k === kpi ? v : !v));
        state.visibleSeries = alreadySolo
          ? { errorRate: true, latency: true, rps: true }
          : {
              errorRate: kpi === 'errorRate',
              latency: kpi === 'latency',
              rps: kpi === 'rps'
            };
        document.querySelectorAll('.series-pill').forEach((p) => {
          p.classList.toggle('active', state.visibleSeries[p.dataset.series]);
        });
        drawChart();
      }
    });
  });

  document.querySelectorAll('.series-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      const s = pill.dataset.series;
      state.visibleSeries[s] = !state.visibleSeries[s];
      pill.classList.toggle('active', state.visibleSeries[s]);
      drawChart();
    });
  });

  $('time-window-select').addEventListener('change', (e) => {
    state.timeWindow = Number(e.target.value);
    drawChart();
  });

  $('btn-clear-route').addEventListener('click', () => {
    state.selectedRouteFilter = 'ALL';
    $('log-filter-label').textContent = 'Showing all routes';
    renderLogs();
  });

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(`tab-${btn.dataset.tab}`).classList.add('active');
    });
  });

  $('log-level-filter').addEventListener('change', renderLogs);
  $('log-search').addEventListener('input', renderLogs);

  $('btn-copy-cmd').addEventListener('click', async () => {
    try {
      await navigator.clipboard?.writeText($('rollback-cmd').textContent || '');
      $('btn-copy-cmd').textContent = 'Copied ✓';
      setTimeout(() => {
        $('btn-copy-cmd').textContent = 'Copy';
      }, 1500);
    } catch {
      // Clipboard blocked in non-HTTPS context
    }
  });

  $('btn-mark-resolved').addEventListener('click', async () => {
    const id = state.selectedIncidentId || state.incidents[0]?.id;
    if (!id) return;
    await apiPost(`/api/incidents/${id}/resolve`, { note: 'Manually marked resolved in Command Center' });
    void loadOverview();
  });

  $('btn-reanalyze').addEventListener('click', async () => {
    const id = state.selectedIncidentId || state.incidents[0]?.id;
    if (!id) return;
    $('btn-reanalyze').textContent = 'Analyzing...';
    await apiPost(`/api/incidents/${id}/reanalyze`, {});
    $('btn-reanalyze').textContent = '↻ Re-Analyze';
    void loadOverview();
  });

  $('btn-download-pm').addEventListener('click', () => {
    const inc = state.incidents.find((i) => i.id === state.selectedIncidentId) || state.incidents[0];
    if (!inc?.postMortemFile) return;
    window.open(`/api/postmortems/${encodeURIComponent(inc.postMortemFile)}`, '_blank');
  });

  $('btn-modal-download-pm').addEventListener('click', () => {
    if (!state.selectedModalPmFile) return;
    window.open(`/api/postmortems/${encodeURIComponent(state.selectedModalPmFile)}`, '_blank');
  });

  $('btn-settings').addEventListener('click', () => $('modal-settings').classList.remove('hidden'));
  $('btn-save-settings').addEventListener('click', async () => {
    const geminiApiKey = $('input-gemini-key').value;
    const sloTarget = Number($('input-slo-target').value);
    await apiPost('/api/settings', {
      ...(geminiApiKey ? { geminiApiKey } : {}),
      sloTarget
    });
    $('modal-settings').classList.add('hidden');
    void loadOverview();
  });

  $('btn-postmortems').addEventListener('click', async () => {
    $('modal-postmortems').classList.remove('hidden');
    const res = await fetch('/api/postmortems');
    const data = await res.json();
    const list = $('pm-file-list');
    const files = data.postmortems || [];
    if (!files.length) {
      list.innerHTML = '<div class="muted">No post-mortems generated yet.</div>';
      $('pm-file-preview').textContent = '';
      return;
    }
    list.innerHTML = files
      .map((f, idx) => `<button class="pm-file-btn ${idx === 0 ? 'active' : ''}" data-file="${escapeHtml(f.filename)}">${escapeHtml(f.filename)}</button>`)
      .join('');

    const loadPm = async (filename) => {
      state.selectedModalPmFile = filename;
      $('btn-modal-download-pm').disabled = false;
      const r = await fetch(`/api/postmortems/${encodeURIComponent(filename)}`);
      $('pm-file-preview').textContent = await r.text();
    };
    list.querySelectorAll('.pm-file-btn').forEach((b) => {
      b.addEventListener('click', () => {
        list.querySelectorAll('.pm-file-btn').forEach((x) => x.classList.remove('active'));
        b.classList.add('active');
        void loadPm(b.dataset.file);
      });
    });
    void loadPm(files[0].filename);
  });

  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => $(btn.dataset.close).classList.add('hidden'));
  });

  window.addEventListener('resize', drawChart);
}

setupChartHover();
bindEvents();
setInterval(updateMttrStopwatch, 1000);
void loadOverview();
connectSse();
