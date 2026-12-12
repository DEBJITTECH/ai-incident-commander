# Contributing to AegisOps

Thank you for contributing to **AegisOps — AI Incident Commander & Automated Post-Mortem Triage System**.

## Ground Rules
1. **Zero Secret Leaks:** Never commit `.env` files, Google Gemini API keys, Slack/Discord webhooks, or cloud credentials. Always use `.env.example` for placeholders.
2. **Test Before Pushing:** Run the full test suite and syntax checks before opening any pull request:
   ```bash
   cd triage-engine
   npm test
   ```
3. **Preserve Offline Resilience:** Any new AI provider integration must keep the deterministic offline 3-signal heuristic fallback intact so local/viva demos never fail without network access.
4. **Keep Modules Single-Purpose:** Place metric collectors in `triage-engine/collectors/`, parsing logic in `promParser.js`, and state management in `incidentStore.js`.
5. **Follow Code of Conduct:** All contributors must adhere to [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Pull Request Workflow
1. Fork the repository and create a feature branch from `main` (e.g., `feat/slack-notifier` or `fix/promql-quantile`).
2. Add or update unit/integration tests in `triage-engine/tests/commander.test.js`.
3. Update `README.md` if you add new environment variables, API endpoints, or simulated fault profiles.
4. Open a Pull Request describing the problem, solution, and test results.
