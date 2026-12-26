# Configuration

The application validates runtime configuration with Zod in
`src/lib/env.ts`. Keep this page synchronized with the public `env.example`
and the schema. Never commit populated environment files or credentials.

## Required browser configuration

| Variable                        | Requirement                         |
| ------------------------------- | ----------------------------------- |
| `NEXT_PUBLIC_SUPABASE_URL`      | Valid Supabase URL                  |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Non-empty public anon key           |
| `NEXT_PUBLIC_APP_URL`           | Valid canonical application URL     |
| `NEXT_PUBLIC_APP_ENV`           | `local`, `staging`, or `production` |
| `NEXT_PUBLIC_GOOGLE_CLIENT_ID`  | Non-empty OAuth client ID           |

`GOOGLE_CLIENT_SECRET` is read by the local Supabase Auth configuration and is
server-only. Without it, Google sign-in is unavailable; email sign-in still
works.

`NEXT_PUBLIC_ENABLE_PRODUCT_GUIDES` is an optional boolean and defaults to
`false`. The optional marketing identifiers are
`NEXT_PUBLIC_GA_MEASUREMENT_ID`, `NEXT_PUBLIC_GOOGLE_ADS_ID`,
`NEXT_PUBLIC_LINKEDIN_PARTNER_ID`, `NEXT_PUBLIC_APOLLO_TRACKER_APP_ID`, and
`NEXT_PUBLIC_META_PIXEL_ID`. Product analytics uses the optional
`NEXT_PUBLIC_POSTHOG_KEY` and `NEXT_PUBLIC_POSTHOG_HOST`; consent and regional
privacy rules still apply. Browser error reporting uses the optional
`NEXT_PUBLIC_SENTRY_DSN`. Every integration remains inert when its variable is
unset.

## Required server configuration

| Variable                    | Requirement                       |
| --------------------------- | --------------------------------- |
| `R2_ENDPOINT`               | Valid S3-compatible endpoint      |
| `R2_ACCESS_KEY_ID`          | Non-empty storage credential      |
| `R2_SECRET_ACCESS_KEY`      | Non-empty storage credential      |
| `SMTP_HOST`                 | Non-empty SMTP host               |
| `SENDER_EMAIL`              | Valid sender address              |
| `NOTIFICATION_SENDER_EMAIL` | Valid notification sender address |
| `FOUNDER_SENDER_EMAIL`      | Valid founder-help sender address |
| `COOKIE_SECRET`             | At least 32 characters            |

`SUPABASE_SERVICE_ROLE_KEY` is optional in the schema but required by real
public-link and server workflows. `R2_REGION` defaults to `auto` and
`R2_BUCKET` defaults to `dockosha`. `SMTP_PORT` defaults to `54325` and
`SMTP_USER`/`SMTP_PASS` must be set together; both are required outside local
development. `COMMENTS_AUTHOR_SECRET` is optional and must be at least 32
characters when set.

The optional lifecycle settings are
`LIFECYCLE_PROCESSOR_SECRET`,
`LIFECYCLE_DELAY_SETUP_INCOMPLETE_1H_MS`,
`LIFECYCLE_DELAY_SETUP_INCOMPLETE_2D_MS`,
`LIFECYCLE_DELAY_FOUNDER_HELP_DAY_1_MS`,
`LIFECYCLE_DELAY_TRIAL_ENDING_OFFSET_MS`,
`LIFECYCLE_INACTIVITY_THRESHOLD_MS`, and
`LIFECYCLE_RECENT_NUDGE_WINDOW_MS`. The timing overrides apply only in local
development.

`VIEW_ALERT_QUIET_MS` shortens the two-minute quiet period before a visit's
view alert is sent. It takes whole milliseconds up to 120000, applies only in
local development, and the Playwright web server sets it to 30000.

`SENTRY_DSN` is an optional server-only URL. Sentry is disabled when both it and
`NEXT_PUBLIC_SENTRY_DSN` are unset. `SENTRY_AUTH_TOKEN` is an optional build-only
credential for source-map upload and must never be committed.
Stripe's optional variables are `STRIPE_MODE` (one of `local`, `staging`,
`production`, `test`, or `live`; default `local`), `STRIPE_SECRET_KEY`, and
`STRIPE_WEBHOOK_SECRET`; self-hosters may leave billing unconfigured.

## Paid feature switches

Three optional server-only switches control the paid features of the REST API,
MCP and AI processing. They are read in `src/lib/featureSwitches.ts`. Values
are case-insensitive; an unset, empty or unknown value means the default, so a
typo never turns on a feature that is off by default.

| Variable        | Values               | Default | Effect when off                                                                |
| --------------- | -------------------- | ------- | ------------------------------------------------------------------------------ |
| `REST_API`      | `on`, `off`          | `on`    | Every REST API request is refused for every workspace, existing keys included. |
| `MCP_ACCESS`    | `off`, `named`, `on` | `off`   | MCP access is refused for every workspace.                                     |
| `AI_PROCESSING` | `off`, `named`, `on` | `off`   | AI document processing is refused for every workspace.                         |

### Named workspaces

`MCP_ACCESS` and `AI_PROCESSING` can be opened to a few workspaces before
everyone gets them. With `named`, the feature is on only for the workspaces in
`AI_NAMED_WORKSPACES`, and off for all others. One list serves both switches,
and each switch has its own value.

```bash
AI_PROCESSING=named
MCP_ACCESS=off
AI_NAMED_WORKSPACES=6f1d2c3b-4a59-4e68-8f70-1a2b3c4d5e6f,0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d
```

- Write whole workspace ids, separated by commas. Spaces and line breaks also
  separate them.
- An entry that is not a workspace id is ignored, and the server log says how
  many were. The other entries still count. There is no wildcard, and an empty
  list names nobody.
- The list has no effect with `off` or `on`.
- The list stays on the server. The app tells a member only whether a feature
  is on in their own workspace and whether it is open to every workspace.
- The pricing page and the plan picker list a feature only when its switch is
  `on`, also in a named workspace.
- The values are read when the server starts, so a change needs a restart or a
  new deployment.

### When a feature is allowed

A switch alone never grants a feature. The server allows a paid feature only
when all three of these hold:

- **Eligible:** the workspace's plan includes it. `rest_api`, `mcp_access` and
  `ai_processing` are on Essential, Plus and Max and need an `active`
  subscription inside its current period: a trial, a past-due or an expired
  subscription is not eligible. Audit log export keeps its earlier rule and is
  included during an Essential trial.
- **Installed:** the linked add-on lists the feature in its manifest. Core
  alone installs none of them.
- **Enabled:** its switch is on for the workspace. Audit log export has no
  switch.

The switches are independent: `AI_PROCESSING=off` does not affect the REST
API, and `REST_API=off` does not affect audit log export. In the app, a
feature that is off for the workspace is hidden or shows a short note that it
is turned off, never an upgrade prompt.

## Off switches for changed paths

Some changes keep their previous behavior available for one release. These
optional server-only switches are read in `src/lib/featureSwitches.ts` and
`src/lib/changedPathSwitches.ts`. An unset, empty or unknown value means the
default. `env.example` lists all of them.

| Variable               | Values               | Default   | Effect of the previous value                                                                                                                      |
| ---------------------- | -------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BILLING_PERIOD_DATES` | `on`, `off`          | `on`      | `off` stores no new billing periods of paid subscriptions, as before. Dates already stored still count: see the note below.                       |
| `MEMBER_ACCESS_WRITES` | `session`, `service` | `session` | `service` writes changes to a member's access from the server instead of as the person who makes them, so the audit log may not name that person. |

With `BILLING_PERIOD_DATES=off`, a stored end date stays until the next Stripe
message about that subscription empties it. Until then it still ends access 7
days after it passes, although the subscription may have renewed. When you turn
the switch off, also empty the dates this version stored:

```sql
update public.workspace_subscriptions
set current_period_started_at = null, current_period_ends_at = null,
    period_checked_at = null, period_from_item = false, updated_at = now()
where period_from_item and provider = 'stripe'
  and provider_subscription_id is not null;
```

Do the same before you deploy a version older than the switch, which gives no
days of grace.

## Custom domains

The optional server-only variables are `CLOUDFLARE_API_TOKEN`,
`CLOUDFLARE_ZONE_ID`, `CLOUDFLARE_CUSTOM_HOSTNAME_FALLBACK_ORIGIN`, and
`CLOUDFLARE_WORKER_ORIGIN_SECRET`. The application can boot without these
values. Every custom-domain operation requires all four, and the worker origin
secret must be at least 32 characters; otherwise the operation returns a typed
503 configuration error and does not use an implicit DNS target.

## Document processing

DocYantra is a mandatory direct `0.0.30` dependency. Its package and capability
contract are validated at startup and per operation; invalid or out-of-envelope
work fails closed. There is no provider-selection or engine-version environment
variable and no fallback converter.

## Testing variables

`CI` is consumed by tooling. `PLAYWRIGHT_BASE_URL` defaults to
`http://localhost:3000`, and `MAILPIT_BASE_URL` defaults to
`http://localhost:54324` when omitted.

Server-only values must never be prefixed with `NEXT_PUBLIC_`. Store all
credentials outside the repository.
