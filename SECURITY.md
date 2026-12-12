# Security Policy

## Supported Versions
| Version | Supported |
| --- | --- |
| `1.x` (main) | Yes |

## Security Rules for Deployment & Contributors
1. **API Key Hygiene:** Never store `GEMINI_API_KEY` in source code, `docker-compose.yml` literals, or client-side browser bundles. Pass keys via environment variables or the in-memory Settings modal (`POST /api/settings`).
2. **Input & Payload Bounds:** Both `demo-app` and `triage-engine` enforce a 1 MB JSON body limit and reject malformed JSON with HTTP `400`.
3. **Path Traversal Protection:** Post-mortem downloads (`/api/postmortems/:filename`) sanitize filenames with `path.basename` and static asset serving verifies paths stay inside `publicDir`.
4. **Demo Isolation:** The FaultLab simulator (`/admin/deploy`, `/admin/traffic`) is designed for local/lab demonstration environments. Do not expose `/admin/*` endpoints to the public internet without authentication middleware.

## Reporting a Vulnerability
If you discover a security vulnerability, please do **not** open a public issue with exploit details. Instead, report it privately via GitHub Security Advisories on this repository or contact the maintainer directly. We aim to acknowledge reports within 48 hours.
