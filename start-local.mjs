import { createDemoApp } from './demo-app/server.js';
import { createTriageServer } from './triage-engine/server.js';

const DEMO_PORT = Number(process.env.DEMO_APP_PORT || 4001);
const TRIAGE_PORT = Number(process.env.PORT || 4000);

const demoApp = createDemoApp({ port: DEMO_PORT });
await new Promise((resolve) => demoApp.server.listen(DEMO_PORT, resolve));
console.log(`[FaultLab API]   http://localhost:${DEMO_PORT}  (metrics: /metrics)`);

const triage = createTriageServer({
  port: TRIAGE_PORT,
  demoAppUrl: `http://localhost:${DEMO_PORT}`
});
await new Promise((resolve) => triage.server.listen(TRIAGE_PORT, resolve));
console.log(`[AegisOps UI]    http://localhost:${TRIAGE_PORT}`);
console.log(`Press Ctrl+C to stop.`);

process.on('SIGINT', async () => {
  await triage.stop();
  await demoApp.stop();
  process.exit(0);
});
