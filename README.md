# AegisOps — AI Incident Commander & Automated Post-Mortem Triage System

[![License: MIT](https://img.shields.io/badge/License-MIT-22d3ee.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-10b981.svg)](https://nodejs.org/)
[![Docker Stack](https://img.shields.io/badge/Observability-Prometheus%20%7C%20Alertmanager%20%7C%20Loki%20%7C%20Grafana-a78bfa.svg)](docker-compose.yml)

**AegisOps** is an autonomous DevOps & AIOps observability platform that correlates **Prometheus metrics**, **Grafana Loki logs**, and **Git deployment diffs** using **Google Gemini** (with an automatic deterministic offline fallback) to diagnose production incidents, execute safe rollbacks, and generate structured Markdown post-mortem reports.

![AegisOps Architecture Diagram](docs/architecture.jpg)

---

## Step-by-Step Architecture & Workflow

```mermaid
flowchart LR
    A[1. FaultLab Microservice<br/>:4001 /metrics & logs] --> B1[2a. Prometheus Metrics<br/>5xx, p95, DB Pool, RSS]
    A --> B2[2b. Loki Error Logs<br/>Version-Isolated]
    A --> B3[2c. Git Deploy Diffs<br/>SHA, Author, Code Diff]
    B1 --> C[3. Alert Rules /<br/>Alertmanager Webhook]
    B2 --> D[4. AI Triage Engine<br/>Gemini 2.5 Flash + Heuristic]
    B3 --> D
    C --> D
    D --> E1[5a. Interactive SRE UI<br/>6 KPIs + Live SSE]
    D --> E2[5b. Safe Rollback<br/>to v1.4.2-stable]
    D --> E3[6. Markdown Post-Mortem<br/>MTTD & MTTR Report]
```

### Step 1: FaultLab Demo Microservice (`demo-app/server.js`)
- Simulates realistic traffic across `/api/orders`, `/api/payments`, and `/api/inventory`.
- Exports real Prometheus text exposition metrics at `/metrics` (`http_requests_total`, `http_request_duration_seconds_bucket`, `active_db_connections`, `process_resident_memory_bytes`, `nodejs_eventloop_lag_seconds`, `job_queue_depth`).
- Supports live deployment switches (`v1.4.2-stable`, `v1.5.0-null-pointer`, `v1.5.1-db-pool-leak`, `v1.5.2-latency-spike`, `v1.5.3-memory-pressure`) and tracks `lastHealthyVersion` so rollbacks never revert to another broken release.

### Step 2: 3-Signal Collection (`triage-engine/collectors/`)
- **Metrics (`prometheusCollector.js` + `promParser.js`):** Computes RPS, 5xx error rate %, and PromQL-style interpolated `p95` latency (`histogram_quantile`) from buckets.
- **Logs (`lokiCollector.js`):** Queries Grafana Loki HTTP API or the version-isolated FaultLab log stream (`version` + `since` filters prevent old errors from polluting new incidents).
- **Git & Deploys (`gitHistoryCollector.js`):** Retrieves the suspect commit SHA, author, summary, and unified code diff.

### Step 3: Autonomous & Alertmanager Detection (`triage-engine/server.js`)
- Evaluates threshold rules (`5xx >= 8%`, `p95 >= 750ms`, `DB Pool >= 82%`, `Memory >= 80%`) and accepts real Alertmanager webhooks at `POST /api/webhooks/alertmanager` (including `status: "resolved"` handling).
- Computes exact **Mean Time to Detect (MTTD)** from deployment start to alert trigger.

### Step 4: Gemini AI + Offline Fallback Analysis (`triage-engine/analyzer.js`)
- Sends correlated 3-signal context to **Google Gemini (`gemini-2.5-flash`)** when `GEMINI_API_KEY` is configured and normalizes the structured JSON response.
- Automatically falls back to the deterministic 3-signal correlation engine if offline or unconfigured so live demonstrations never fail.

### Step 5: Interactive SRE Command Center UI (`triage-engine/public/`)
- **6 Interactive KPI Cards:** SLO Attainment & Error Budget (click to cycle SLO target), 5xx Error Rate, p95 Latency, Throughput (RPS), Avg MTTD (click to jump to incident history), and Avg MTTR (click to open Post-Mortem Archive).
- **Live Telemetry Canvas Chart:** Multi-series real-time chart with deployment markers and hover crosshair tooltips.
- **Saturation Rings & Clickable Service Topology:** Live DB Pool, Memory RSS, and SLO Budget rings plus clickable microservice nodes that filter live logs by route.
- **One-Click & Auto-Rollback:** Reverts `demo-app` back to `v1.4.2-stable` and records live **MTTR**.

### Step 6: Automated Post-Mortem Generation (`triage-engine/incidentStore.js`)
- Writes structured Markdown incident reports (executive summary, quantitative impact, 3-signal evidence, timeline, remediation, action items) into `postmortems/` and lets you inspect or download `.md` files directly from the UI.

```mermaid
sequenceDiagram
    participant Dev as Fault Simulator
    participant App as FaultLab API (:4001)
    participant Triage as AegisOps Engine (:4000)
    participant AI as Gemini / Heuristic
    participant UI as SRE Dashboard

    Dev->>App: Deploy v1.5.0-null-pointer
    App-->>Triage: /metrics (5xx spike) + /admin/logs (TypeError)
    Triage->>AI: Correlate Metrics + Logs + Git Diff
    AI-->>Triage: Root Cause + Confidence + Rollback Target
    Triage-->>UI: SSE Incident Alert + Live MTTR Stopwatch
    UI->>Triage: Click "Approve & Rollback"
    Triage->>App: POST /admin/deploy (v1.4.2-stable)
    Triage-->>UI: Incident RESOLVED + Saved Post-Mortem .md
```

---

## Quick Start

### Option A: Instant Local Mode (Zero Dependencies, Node.js 22+)
```bash
# Optional: set Gemini API key (or configure inside UI "Gemini Config")
# export GEMINI_API_KEY="your-key-here"

node start-local.mjs
```
Open **http://localhost:4000** in your browser.

### Option B: Full Docker Observability Stack
```bash
docker compose up --build
```
- **AegisOps Command Center:** http://localhost:4000
- **FaultLab Demo API & `/metrics`:** http://localhost:4001/metrics
- **Prometheus:** http://localhost:9090
- **Alertmanager:** http://localhost:9093
- **Grafana:** http://localhost:3000 (`admin` / `admin`)

### Run Automated Tests
```bash
cd triage-engine
npm test
```

---

## Project Rules, Governance & License

| Document | Purpose |
| --- | --- |
| [LICENSE](LICENSE) | **MIT License** — permissive open-source license (`Copyright © 2026 DEBJITTECH`) |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Contributor rules, branch conventions, test gate (`npm test`), and offline fallback preservation |
| [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) | Contributor Covenant v2.1 community standards |
| [SECURITY.md](SECURITY.md) | Secret hygiene rules, payload bounds, path-traversal guards, and vulnerability reporting |
| [.gitignore](.gitignore) | Excludes `.env`, `node_modules/`, and generated runtime `postmortems/*.md` |
