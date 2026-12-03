# Security

## Reporting a vulnerability

Please **don't open a public issue** for security problems. Use GitHub's
[private vulnerability reporting](https://github.com/Mopat1/blast-radius/security/advisories/new)
instead. You'll get a reply within a few days.

## How BlastRadius Cloud protects users

| Area | Protection |
|---|---|
| Passwords | Argon2id hashing; legacy hashes upgraded on next login; common and short passwords refused |
| Sessions | JWT in an `HttpOnly`, `Secure`, `SameSite=Lax` cookie scoped to `/api` — never readable by JavaScript or stored in localStorage |
| CSRF | Per-session HMAC token required on every write, plus same-origin `Origin` check |
| Session revocation | Logout bumps a per-user token version, invalidating every session at once |
| Brute force | Per-IP and per-account rate limits; lockout after 5 failures behaves identically for unknown emails (no account enumeration) |
| Rate limiting | Global per-IP limit on the API, stricter limits on auth, demo, repository creation, analysis and AI endpoints, with `Retry-After` |
| Repository sources | Only public `https://` URLs on an allowlist of hosts (GitHub, GitLab, Bitbucket, Codeberg). No local paths, credentials, custom ports, IP literals or non-https transports — blocks SSRF and server file disclosure |
| Cloning | Scrubbed environment (no server secrets), no prompts, no symlinks, no submodules, no hooks, timeout and size cap |
| Parsing | Symlinks and files outside the repository are never read; file size and file count limits |
| Multi-tenancy | Every repository query checks ownership (other users' repos return 404); per-user repository quota |
| Demo workspace | Shared and therefore read-only |
| HTTP | Strict CSP (`default-src 'self'`, no inline scripts or styles), HSTS, `X-Frame-Options: DENY`, `nosniff`, strict referrer and permissions policies, `no-store` on API responses, request size limits, Host header allowlist |
| Errors and logs | Clients get generic messages with a request id; validation errors never echo submitted values; logs redact passwords, tokens, DB URLs and API keys |
| AI notes | Only the computed impact summary is sent to Gemini — never source code; the API key stays server-side; per-user rate limit |
| Configuration | All secrets come from environment variables; production refuses to start without a strong secret or with unsafe settings |
| Supply chain | `pip-audit`, `npm audit`, gitleaks history scan and Dependabot in CI |
| Privacy | Users can delete their account and all stored analyses; fonts and libraries are self-hosted (no third-party requests) |

## Operating the service safely

- Set secrets only in the Render dashboard (Environment tab). Never commit `.env`.
- Rotate `BLASTRADIUS_SECRET` if you suspect it leaked (this signs everyone out).
- Rotate the Neon database password from the Neon console if the connection string is ever exposed, then update `BLASTRADIUS_DB` on Render.
