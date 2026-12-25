# Slack app setup (operator / founder)

Tickzy connects to customers' Slack workspaces through **one Slack app owned by the operator** (ADR-038). Create it once:

1. https://api.slack.com/apps → *Create New App* → *From scratch*, name "Tickzy", in your own Slack workspace.
2. **OAuth & Permissions**
   - *Redirect URLs*: `https://<app domain>/v1/channels/slack/oauth/callback` (HTTPS, no port; the app domain serves `/v1`).
   - *Bot Token Scopes* (and why — reused for the Marketplace review, T-310):
     | Scope | Why |
     |---|---|
     | `channels:read`, `groups:read` | list the channels an admin can connect (public, and private ones Tickzy is invited to) |
     | `channels:history`, `groups:history` | receive messages in connected channels (Events API, T-305) |
     | `chat:write`, `chat:write.customize` | post replies, under the agent's name and avatar (T-306); triage threads (T-307); SLA alerts as DMs and thread notes (T-402b-3b) |
     | `users:read`, `users:read.email` | map a Slack user to a customer contact by email (T-305); find an agent's own Slack account by their sign-in email for SLA DMs (T-402b-3b) |
     | `reactions:read` | the emoji ingestion mode (T-305) |
     | `files:read` | import files shared in connected channels (T-305b-2b). Workspaces connected before this scope existed must disconnect and connect again |
   - *User Token Scopes*: `chat:write` only — asked from each member who chooses to reply as themselves (T-306b, ADR-056), never at install.
   - Do **not** enable token rotation yet (irreversible; ADR-038).
3. **Basic Information** → *App Credentials*: copy the Client ID, Client Secret and Signing Secret into the server environment as `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET` (a secret manager, never the repository).
4. Generate the token-encryption key ring: `TOKEN_ENCRYPTION_KEYS=k2026a:$(head -c 32 /dev/urandom | base64)`. Store it like a database password. To rotate: put a new key **first** (`k2027:…,k2026a:…`); keep old keys until every stored token was re-sealed.
5. *Manage Distribution* → enable public distribution when customers outside your own Slack should install it (needed before the Marketplace, T-310 — answers drafted in `slack-marketplace.md`). The Slack ToS legal review (founder) comes before the Slack channel goes public.
6. **Event Subscriptions** → enable; *Request URL*: `https://<api host>/ingest/slack` (Slack sends a signed `url_verification` first). *Subscribe to bot events*: `message.channels`, `message.groups`, `reaction_added` (emoji mode), `app_uninstalled`, `tokens_revoked`.
7. **App Home** → *Show Tabs* → enable the **Messages Tab** (SLA warnings and breaches arrive there as direct messages from the app, T-402b-3b / ADR-049; with it off Slack refuses them and they are recorded as not sent). Untick "Allow users to send Slash commands and messages from the messages tab" — Tickzy does not read DMs.
