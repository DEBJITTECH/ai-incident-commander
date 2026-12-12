/**
 * Collects recent deployments and commit diffs from the FaultLab service state
 * so the triage analyzer can correlate incidents to exact code changes.
 */
export async function collectGitDeploymentContext({ demoAppUrl }) {
  try {
    const res = await fetch(`${demoAppUrl.replace(/\/$/, '')}/admin/state`, {
      signal: AbortSignal.timeout(2500)
    });
    if (res.ok) {
      const state = await res.json();
      const latestDeploy = state.deployHistory?.[0] || null;
      return {
        source: 'deploy_tracker',
        currentVersion: state.currentVersion,
        lastHealthyVersion: state.lastHealthyVersion || 'v1.4.2-stable',
        deployedAt: state.deployedAt,
        latestDeploy,
        recentDeploys: (state.deployHistory || []).slice(0, 6),
        commitDiff: state.release?.diff || '',
        commitSummary: state.release?.summary || ''
      };
    }
  } catch {
    // Ignore unreachable demo-app
  }

  return {
    source: 'unavailable',
    currentVersion: 'unknown',
    lastHealthyVersion: 'v1.4.2-stable',
    latestDeploy: null,
    recentDeploys: [],
    commitDiff: '',
    commitSummary: ''
  };
}
