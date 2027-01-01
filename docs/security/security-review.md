# Security review before the first customers (T-604)

_2027-01-01, commit range of pull request 2. Done by the coding agent: it is **not** an independent review. The founder reviews authentication, permissions, deletion/export and migrations (TM-2); an external penetration test follows before general availability (checklist below)._

## SEC-1…14

| | Requirement | Verdict | Evidence |
|---|---|---|---|
| SEC-1 | Session cookies | ✅ | `httpOnly`, `Secure` (production refuses otherwise), `SameSite=Lax`, secrets stored hashed; `auth.test.ts`, checked again over TLS by the release rehearsal. *Recommendation 1* |
| SEC-2 | CSRF | ✅ | Origin allow-list on every write, also without a cookie; `auth.test.ts`, smoke test on each deployment |
| SEC-3 | Tenant isolation | ✅ | Row security enabled **and** forced on every table except `_migrations` and `ops_heartbeats` (no customer data); app role has neither superuser nor bypass; 40 definer functions, all with a fixed `search_path` and closed to `PUBLIC`; isolation suites; **new:** every route called by a stranger (`routes-security.test.ts`) |
| SEC-4 | Input validation | ✅ | zod on every route; **new:** the same test switches validation off and shows that each handler still refuses callers by itself |
| SEC-5 | Output encoding | ✅ | No raw HTML anywhere in the web app or widget (searched); messages render from an allow-listed tree (ADR-035); strict CSP, `e2e-csp.cjs` |
| SEC-6 | Provider tokens encrypted | ✅ | Envelope AES-256-GCM bound to workspace and row (ADR-038); `vault.test.ts` |
| SEC-7 | Webhook signatures | ✅ Slack, Postmark | Verified on raw bytes before parsing, constant time, 5 min freshness for Slack. Linear and Jira do not exist yet (T-601, T-602) |
| SEC-8 | SSRF guard | ✅ | Customer-controlled URLs only through `safeFetch`; other outbound calls go to addresses from our own configuration (searched) |
| SEC-9 | Rate limiting | ✅ one web machine | ADR-023; per address, per person, per workspace for webhooks. In memory: a second machine needs a shared store (TM-1) |
| SEC-10 | Audit log | ✅ | Every admin write; append-only for the app role |
| SEC-11 | Prompt injection | ✅ for what exists | ADR-059…062: customer text only in data position, no tools, choices from fixed lists, spend cap. Drafts (T-505) need their validator |
| SEC-12 | Secrets | ✅ | Environment only; **new:** the running processes do not hold the database owner's password; errors and logs are scrubbed of parameters, tokens and addresses |
| SEC-13 | Scanning | ✅ | Each push: tracked files and **(new) the whole git history** for secrets, dependencies, SAST, **(new) the container image**; actions pinned by commit |
| SEC-14 | Files on their own domain | ✅ | ADR-036; signed short links, forced download, sandbox; ClamAV in a browser suite with the real scanner |

## Results of the scans
- Git history: 1 863 file versions in 95 commits, no secret. The scanner was first shown to find a planted token and private key.
- Dependencies: no high or critical. Left: 3 low, 4 moderate, all in development tools. `ws` (4 high advisories) and `js-yaml` were updated.
- Image: no high or critical with a correction available. 12 high in Debian packages have none yet; the scan fails once one appears.
- GitGuardian on pull request 2 reports a "generic password" in `scripts/e2e.mjs` (commit 939c6e8): the local development password `tickzy_app`, published in `.env.example`, valid nowhere else. False positive.

## Recommendations (founder decision: authentication is not changed without review)
1. Name the session cookie `__Host-…`, as the OAuth cookie already is: a subdomain could then never plant one. Everybody signs in once more, so best **before** the first customers.
2. Two-factor sign-in for admins who use email links, before general availability.
3. A second person reads `modules/auth`, `http/auth.ts` and `permissions.ts` (TM-2).

## Penetration test checklist (external, before general availability)
Give the tester staging, two workspaces, one account per role, the API description (`/v1/openapi.json`) and the threat model.
- [ ] Tenants: every id of workspace A used from B — REST, WebSocket topics, search, exports, file links, merge, bulk
- [ ] Roles: viewer and collaborator towards admin; API token beyond its scopes; a removed member with an open session and socket
- [ ] Sign-in: link guessing and reuse, login CSRF, session fixation, OAuth state/nonce/PKCE, account linking by unverified email (nOAuth)
- [ ] Stored XSS through email, Slack formatting, names, labels, file names, widget, knowledge pages
- [ ] Widget: forged identity, another visitor's conversation, embedding on a site that is not allowed
- [ ] Webhooks: forged, replayed, oversized; email from a spoofed sender joining somebody's conversation
- [ ] SSRF through the knowledge crawler: redirects, DNS rebinding, IPv6 forms, cloud metadata
- [ ] Files: type confusion, zip bombs, virus test file, expired and altered links
- [ ] Export and deletion: another workspace's, CSV formulas, cancelling, erased people in search and AI answers
- [ ] AI: instructions inside customer messages; cost exhaustion
- [ ] Limits behind the real proxy: `X-Forwarded-For` spoofing
- [ ] Hosting: open ports, `/metrics` from outside, TLS, bucket permissions, GitHub and Fly access
