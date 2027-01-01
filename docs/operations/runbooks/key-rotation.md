# Runbook: change a key

Leaked (in a log, a chat, a repository, a lost laptop)? Change it **now**, then find out who used it. Otherwise yearly, and when somebody with access leaves. Removing it from git is not enough: it was seen.

`fly secrets set NAME=value --app <app>` restarts the processes one by one. Use the same value nowhere else.

| Key | How | What people notice |
|---|---|---|
| `DATABASE_URL` password | New password in the URL, `fly secrets set --stage`, then deploy the running release: `release` gives it to the role | Up to a minute of errors |
| `DATABASE_OWNER_URL` | Neon → Roles → reset password; here and in the backup app | Nothing |
| `TOKEN_ENCRYPTION_KEYS` | Put a new key **in front**: `k2027b:<new>,k2027a:<old>`. New tokens use the first, old ones still open. Keep the old key until every workspace has reconnected Slack; leaked together with the database → revoke the Slack tokens as well | Nothing |
| `FILES_SIGNING_SECRET` | Replace | Open links to files stop working; reload |
| `POSTMARK_SERVER_TOKEN`, `_ACCOUNT_TOKEN` | Postmark → API tokens: create, set, delete the old one | Nothing |
| `POSTMARK_INBOUND_PASSWORD` | Set it, then at once in the webhook URLs in Postmark (it retries meanwhile) | Emails a few minutes late |
| `SLACK_SIGNING_SECRET`, `SLACK_CLIENT_SECRET` | Slack app → Basic information → regenerate, set at once | Slack messages a few minutes late |
| `GOOGLE_CLIENT_SECRET`, `MICROSOFT_CLIENT_SECRET` | Second secret at the provider, set, delete the first. Microsoft's **expire**: calendar entry | Nothing |
| `S3_*`, backup storage | New token in R2, set, delete the old one | Nothing |
| `ANTHROPIC_API_KEY`, `SENTRY_DSN` | New one, set, revoke the old one | Nothing |
| `FLY_API_TOKEN` (GitHub) | `fly tokens revoke`, create, GitHub environment | Nothing |
| Backup key (`age`) | New pair, new `BACKUP_AGE_RECIPIENT`. Keep the old private key as long as backups made with it exist; if it leaked, delete those | Nothing |

**Sign everybody out** (stolen sessions): as the owner, `DELETE FROM sessions;`. A customer's API token: they revoke it in Settings › API tokens; or `UPDATE api_tokens SET revoked_at = now() WHERE id = '…';`.
