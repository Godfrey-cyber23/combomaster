# ComboMaster Fitness Project Handover

**Audience:** maintainers, administrators, and the next engineering team  
**Source of truth:** checked-in repository and current server code; hosting
accounts and live credentials were not available during this review.

## Contents

1. Executive summary and deployment evidence
2. Architecture and repository map
3. Local setup and operations
4. Environment variables and secrets
5. Authentication, data, and access controls
6. Memberships, checkout, and financial records
7. Uploads and Cloudinary
8. Administrator workflows
9. Privacy, deletion, and retention
10. Tests, monitoring, backups, and release process
11. Known gaps and recommended work
12. Handover checklist

## 1. Executive summary

ComboMaster Fitness is a Node.js/Express application that serves static pages
from `frontend/public`, provides authenticated JSON APIs, and stores application
records in Google Firestore. Firebase Authentication is used by the browser
for supported re-authentication; the backend also manages signed application
sessions. Flutterwave is used for payment initiation and server-side
transaction verification. Cloudinary is the server-side media store.

The repository is evidence of intended configuration, not proof of the live
production environment. `frontend/public/vercel.json` rewrites `/api/*` to
`https://combomaster.onrender.com/api/*`, suggesting a Vercel-hosted frontend
and a Render backend. No Vercel/Render account ownership, custom domain,
deployment credentials, production environment snapshot, or live health check
was available to confirm this arrangement. `firebase.json` configures only
Firestore indexes; it does not configure Firebase Hosting.

Do not treat this guide as confirmation that production secrets, backups,
domain ownership, payment webhooks, Cloudinary assets, or contact details have
been verified.

## 2. Architecture and repository map

### Main components

| Area | Location | Responsibility |
| --- | --- | --- |
| Public pages and dashboards | `frontend/public/` | Static HTML/CSS/JS pages; client/admin dashboard UI |
| Shared frontend components | `frontend/public/components/` | Header/footer, theme, cart count, embedded Tawk.to |
| Frontend upload client | `frontend/public/assets/js/upload-client.js` | Sends files to authenticated backend upload endpoints and reports progress |
| Backend entry point | `backend/server.js` | Express application and static/API routing |
| API routes | `backend/src/routes/` | Auth, client, admin, payments, subscriptions, uploads and public APIs |
| Services/providers | `backend/src/services/`, `backend/src/providers/` | Firestore business logic, Cloudinary, persistent notifications, communications, deletion, payment helpers |
| Database access | `backend/src/firestore.js` | Firebase Admin/Firestore initialization and collection access |
| Automated tests | `backend/tests/` | Node built-in test runner |
| Deployment hints | `frontend/public/vercel.json`, `.github/workflows/ci.yml` | API rewrite and syntax-check workflow |
| Existing technical docs | `docs/` | Architecture, production checklist, Cloudinary handover |

### Global theme system

All public pages and both dashboards load
[`theme.css`](../../frontend/public/assets/css/theme.css) and
[`theme.js`](../../frontend/public/assets/js/theme.js). The stylesheet owns the dark/light
semantic tokens (surfaces, text, borders, form controls, status colors, focus,
and shadows). The controller owns the `cm-theme` preference, applies the
`data-theme` attribute to the document root, synchronizes controls, and emits
`theme:change` for components such as charts. Legacy browser preferences are
migrated once; new code must not read or write page-specific theme keys.

Administrators can change their own view from the dashboard header; that is a
local browser preference, not a site-wide setting. To intentionally change the
brand palette, edit both palettes in `assets/css/theme.css`, then check public
pages and both dashboards. New pages must include the shared controller and
stylesheet in the document head, use semantic variables instead of fixed
surface/text colors, and mark theme controls with `data-theme-toggle`.

### Public site and dashboards

Public pages include Home, About, Services/Training Programs, Membership,
Meal Plans, Shop, Transformations, Contact, Signup, Login, Forgot/Reset
Password, Payment Result, Privacy, and Terms. Client dashboard sections are
Profile & Overview, Meal Plans, Workout Plans, Progress Tracking, Payments,
Goals & Weekly Report, Bookings, Messages, Achievements, and Settings. Admin sections include
Dashboard, Clients, Bookings, Messages, Meal Plans, Workout Plans, Services,
Programs, Payments, Subscriptions, Account Deletions, Website Content &
Images, and Settings.

### Firestore data and key relationships

The code uses collections including `users`, `bookings`, `messages`,
`payments`, `shop_orders`, `subscriptions`, `plans`, `meal_plans`,
`workout_plans`, `plan_assignments`, `progress`, `meal_logs`, `workout_logs`,
`fitness_goals`, `uploaded_assets`, and site-content/communication collections. Exact
collection use can evolve; inspect route and service code before destructive
maintenance.

Financial records are shared business records, not disposable user-owned
files. Never delete an entire customer/order/payment collection as part of a
single-user cleanup.

## 3. Local setup and operations

### Prerequisites

- Node.js compatible with the repository's Node 24 CI workflow.
- npm.
- A Firestore project/service account for integration flows.
- Private provider credentials only for the features being exercised.

### Start locally

From the repository root:

```bash
npm install
cp .env.example .env
# Fill the private local .env values; never commit this file.
npm start
```

The default port in the example is `3000`. For watch mode, use `npm run dev`.
The backend package also has `npm test`; from the repository root use
`npm test`. Do not copy production service-account JSON into the repository.
Set `FIREBASE_SERVICE_ACCOUNT_PATH` to a protected file path or configure the
supported hosting secret mechanism.

### Promote an initial administrator

Register the account first, then run the checked-in script from the repository
root with the registered email:

```bash
node backend/scripts/promote-admin.js admin@example.com
```

The script updates the matching Firestore user role. Limit execution to a
trusted operator with Firestore access. The backend package's current `scripts`
does not define the `admin:promote` npm command that a script error message
mentions; use the direct Node command above until that mismatch is fixed.

### Important runbook principles

- Keep `.env`, service-account files, provider tokens, webhook hashes, and
  exports outside Git and public web roots.
- Back up Firestore before migrations or bulk changes.
- Confirm the target Firebase project and database before running scripts.
- Use a staging project, test payment account, and test Cloudinary environment
  for destructive or provider-facing tests.
- Preserve request references and sanitized error codes for investigation;
  never log authorization headers, secrets, passwords, or full payment
  credentials.

## 4. Environment variables and secrets

`.env.example` contains names/placeholders only. Create the private environment
in the hosting platform's secret manager. Values below describe supported
configuration; optional provider choices must be verified against the provider
account and backend implementation before production use.

| Variable | Requirement / purpose |
| --- | --- |
| `NODE_ENV` | Optional; use `production` in production. |
| `PORT` | Optional; listener port, example default `3000`. |
| `JWT_SECRET` | Required for signed sessions; at least 32 characters. Generate a unique random value per environment. |
| `FIREBASE_PROJECT_ID` | Required Firebase project identifier. |
| `FIREBASE_DATABASE_ID` | Firestore database ID; example/default is `default`. |
| `FIREBASE_SERVICE_ACCOUNT_PATH` | Protected path for backend Firebase Admin credentials. Never serve this file publicly. |
| `PUBLIC_APP_URL` | Public origin used for application links/callback construction. |
| `FRONTEND_URL` | Primary allowed frontend origin. |
| `FRONTEND_URLS` | Optional additional allowed frontend origins, per backend parsing rules. |
| `FLUTTERWAVE_SECRET_KEY` | Server-only Flutterwave API secret for initiating/verifying payments. |
| `FLUTTERWAVE_WEBHOOK_SECRET_HASH` | Server-side webhook verification value configured to match Flutterwave. |
| `CLOUDINARY_CLOUD_NAME` | Server-side Cloudinary product environment name. |
| `CLOUDINARY_API_KEY` | Server-side Cloudinary API key. |
| `CLOUDINARY_API_SECRET` | Server-only Cloudinary secret; never expose to browser code or logs. |
| `BREVO_API_KEY` | Brevo server key for password-reset email. |
| `BREVO_SENDER_EMAIL` | Verified sender address for reset email. |
| `BREVO_SENDER_NAME` | Sender display name; example `ComboMaster`. |
| `EMAIL_PROVIDER` | Optional campaign provider: `stub` (default), `smtp`, `resend`, or `postmark`. Stub logs rather than delivering. |
| `EMAIL_FROM` | Sender address for configured campaign email provider. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` | SMTP campaign transport. Use TLS/provider-recommended settings; `SMTP_PASS` is secret. |
| `RESEND_API_KEY` | Resend campaign provider credential. |
| `POSTMARK_SERVER_TOKEN` | Postmark campaign provider credential. |
| `SMS_PROVIDER` | Optional campaign SMS provider: `stub` (default), `twilio`, or `africastalking`. Stub does not deliver. |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER` | Twilio campaign SMS configuration; auth token is secret. |
| `AT_USERNAME`, `AT_API_KEY`, `AT_FROM`, `AT_SANDBOX` | Africa's Talking campaign SMS configuration; API key is secret. |
| `COMMS_WEBHOOK_SECRET` | Optional secret used to authenticate communication-provider receipt webhooks. |
| `SESSION_LIFETIME` | Optional session-cookie lifetime in seconds; example `3600`. |
| `SESSION_NAME` | Optional session cookie name; example `combomaster_session`. |

### Provider distinctions

- Password-reset emails use the Brevo-specific variables above.
- Campaign email/SMS providers default to `stub`; a successful stub response
  is not evidence that a real message was delivered.
- Flutterwave and Cloudinary secrets belong only in the backend environment.
- Firebase browser configuration is not the Firebase Admin service-account
  secret. Restrict its API key by allowed origins and API scope where the
  provider supports it; enforce authorization in backend rules/routes too.

## 5. Authentication, data, and access controls

- Backend APIs use authenticated sessions and role checks. A client should
  only access their own account data; administrator routes require the admin
  role.
- The client dashboard uses Firebase re-authentication for account deletion
  when the account is Firebase-backed and password re-authentication for the
  password flow.
- Member-only routes enforce membership status. A lapsed/expired membership
  can block client features while public pages remain accessible.
- Member workout logs can include actual duration, exercise sets/repetitions,
  optional weight, and notes. Create requests use per-form UUID idempotency
  keys so a repeated request does not create another log.
- Measurable member goals are stored in `fitness_goals`, keyed to the
  authenticated member. The weekly summary reports saved workouts, activity
  days, progress entries, completed goals, and coach messages. Missed workouts
  are not calculated because plans do not store dated schedules.
- Badge awarding remains disabled until there is a coach verification flow;
  self-reported workout or goal entries are not treated as verified awards.
- The member plan endpoint reads active `plan_assignments` and adapts
  administrator catalog `plans.items` into member meal/workout cards. Older
  member-specific `meal_plans` and `workout_plans` records remain supported.
- User passwords are not stored as plaintext; the server uses password
  verification mechanisms. Never place passwords in tickets or logs.
- Tawk.to is embedded in the shared public layout. Its external chat service
  is separately administered and is not included in this repository.
- Client chat messages are Firestore-backed/polled; typing state is
  in-process memory. This is not a distributed presence service.
- Browser notifications rely on user-granted browser permission. The
  application does not configure remote browser push or a scheduled reminder
  worker.
- Visitor chat and member-to-coach chat are separate features/services.

## Notification centre

The client and admin dashboards use one Firestore-backed notification service
with role-scoped reads and updates. There is no client-supplied recipient ID:
the API binds every list/count/read/delete operation to the authenticated
session's user ID and role.

### Storage model

`notifications/{sha256-id}` records contain `user_id`, `recipient_role`,
`event_key`, `type`, `category`, `title`, `message`, a fixed internal
`navigate_to` section, `essential`, `is_read`, `created_at`, and `read_at`.
The hash is deterministic for recipient role + user ID + event key, so retrying
the same payment callback or event does not create another copy. Notification
messages avoid payment references, credentials, and message bodies.

`user_notification_preferences/{userId}` stores the role and boolean in-app
category preferences. Payment and security notifications are essential and
bypass optional-category settings. Client preferences cover coaching,
bookings, and plan assignments. Admin preferences cover member messages,
bookings, registrations, orders, and operational alerts. Preferences are
deleted with personal data during client account deletion.

### API routes

Both `/api/client` and `/api/admin` expose role-protected endpoints:

| Method and path | Function |
| --- | --- |
| `GET /notifications?limit=&cursor=` | Paged newest-first list plus unread count |
| `GET /notifications/unread-count` | Authoritative unread badge count |
| `PATCH /notifications/:notificationId/read` | Mark one owned notification read |
| `POST /notifications/read-all` | Mark all owned unread notifications read |
| `DELETE /notifications/:notificationId` | Delete one owned notification |
| `GET /notification-preferences` | Read current role's preferences |
| `PUT /notification-preferences` | Validate and update preference categories |

`firestore.indexes.json` defines the composite indexes for recipient/date
pagination and recipient/read-state counts. Deploy updated indexes before
releasing the API to a Firestore project.

### Implemented event producers

- Member registration → administrator.
- Member message → administrators; coach/admin message → the member.
- New booking and member booking changes/cancellation → administrators;
  booking approval/status/reschedule/removal → the member.
- Member progress entry → administrators; plan assignment → member.
- Trial start, membership payment pending/failed/successful, subscription
  activation/cancellation/expiry → member and relevant administrators.
- Subscription ending within three days → member when the application checks
  that subscription.
- Shop order creation and verified successful/failed payment → administrators.
- Password reset completion → the affected account.

The list intentionally excludes scheduled campaign dispatch, real-time web
push, email/SMS delivery, and generic system-error alerts: those are not
configured as notification channels/features here.

### Delivery and operations

The dashboards poll while open at approximately 30-second intervals and skip
polls while the browser tab is hidden. Poll timers stop on logout/unload.
Firestore listeners/WebSockets are not configured, so new events are not
instantaneous. The notification centre has loading, empty, retry/error, read,
delete, pagination, and mark-all states.

Notification persistence is best-effort after the primary business operation;
failures are logged with a safe code and do not roll back a payment, booking,
or account change. Writes are idempotent, and repeating payment callbacks can
recreate a missing notification, but there is not a separate durable
notification outbox or guaranteed automatic retry worker. Monitor server
logs and the underlying payment/booking records for operational reconciliation.

Upcoming-expiry notices are created during an application subscription check
within the three-day window. They are not produced by a scheduled job, so a
member who does not access the app in that window is not guaranteed a
proactive reminder. Password-reset emails continue through the existing
password-reset provider; notification-centre events are in-app only. No
transactional notification email, SMS, or remote browser push is configured.

### Plan assignment mismatch requiring a fix

The admin editor/catalog saves records in `plans`; the member
`/api/client/plans` flow reads IDs on `users` and records in the separate
`meal_plans` and `workout_plans` collections, expecting `days`. Admin
assignment operations also write `plan_assignments`, while
`backend/seed-meal-plans.js` seeds `plans`, not the member-specific
collections. The admin editor's PATCH payload includes fields such as `name`,
`role`, `status`, and plan IDs that the corresponding admin update route does
not accept. As a result, do not promise that editing or assigning a plan
through the current UI will update what a member sees. Reconcile the schema,
route contracts, seeder, UI, and regression tests before relying on plan
assignment operationally.

## 6. Memberships, checkout, and financial records

Membership defaults in code:

| Plan | Monthly | Quarterly | Annual |
| --- | ---: | ---: | ---: |
| Starter | ZMW 350 | ZMW 945 | ZMW 3,360 |
| Premium | ZMW 475 | ZMW 1,280 | ZMW 4,560 |
| Elite | ZMW 600 | ZMW 1,620 | ZMW 5,760 |

The server allows one seven-day trial per eligible account. The implementation
does not automatically collect recurring subscription payments: members
initiate renewal payments. Cancellation preserves access through the current
trial/paid expiry. Do not describe this as automatic recurring billing.

Shop item prices come from server-side `site_content`; the browser cart is
local. The backend checks the payment reference, amount, and currency with
Flutterwave before confirming successful payment. Available payment methods
depend on provider configuration and account/country settings.

Preserve `payments`, `shop_orders`, invoices/receipts, and payment references
for the period required by applicable accounting, tax, fraud, dispute, and
legal obligations. Account deletion must not erase shared financial records
or another customer's order. The current app does not expose a documented
gateway refund operation; use the provider's authorized process and reconcile
the business record.

## 7. Uploads and Cloudinary

The backend uses the official Cloudinary SDK. It validates file content,
extension, MIME type, size, authenticated user/role, and supported category
before upload. Database records store the Cloudinary `public_id`, secure URL,
resource type, delivery type, format, dimensions/size, owner, and reference
state. The browser does not choose an arbitrary Cloudinary URL or public ID.

| Feature | Cloudinary folder | Delivery |
| --- | --- | --- |
| Public CMS/site images | `combomaster/content` | Public |
| Service and plan images | `combomaster/plans` | Public |
| Profile avatars | `combomaster/profile-avatars` | Authenticated |
| Progress photos | `combomaster/progress-photos` | Authenticated |
| Chat attachments | `combomaster/chat` | Authenticated |

Supported images are JPEG, PNG, WebP, or GIF, up to 5 MB for website, plan,
profile, and progress images. Chat supports those images, PDF, plain text,
ZIP, MP3, OGG, WebM, or MP4, up to 10 MB. The backend remains authoritative;
browser previews/validation are not security controls.

Use `docs/CLOUDINARY_UPLOADS.md` for account setup, folder mapping,
replacement/deletion, cleanup retries, and troubleshooting. No Cloudinary
credentials were available for this handover, so no live asset creation or
Cloudinary dashboard verification was performed. Existing legacy
`storage/uploads` paths may remain readable for pre-integration uploads; new
uploads use Cloudinary.

## 8. Administrator workflows

The Admin Dashboard has dedicated sections for clients, bookings, messages,
plans, services/programs, payments, subscriptions, account deletion, website
content/images, and settings.

- **Clients:** search/filter, export CSV/JSON, inspect summary, and soft-delete
  client records. The dashboard's Delete action is not the same as the
  staged permanent self-service deletion workflow.
- **Bookings:** review/filter/update booking status and remove entries.
  Confirm date fields carefully; dashboard summaries and row fields use
  different timestamp names in some paths.
- **Messages:** review member conversations and send replies; attachment
  access is permission-checked.
- **Plans/content:** edit catalog and website content and upload images.
  Verify a member-facing result after assignment; plans do not define a
  weekday schedule unless one is explicitly part of the assigned data.
- **Payments/subscriptions:** review stored payment/subscription states. The
  admin UI is not a Flutterwave refund portal.
- **Account Deletions:** view sanitized operation status and retry failed
  cleanup. The panel is designed not to expose deleted-user private details.
- **Notification centre:** use the bell beside the theme control to view recent
  event records, open the relevant dashboard section, mark one/all read, delete
  an item, and load older pages. Optional in-app categories are managed in
  **Settings → In-dashboard notification preferences**. Essential
  payment/security alerts remain enabled.
- **Settings:** configure selected app/chat behavior. Provider credentials
  must be set in the backend environment, not this UI.

The dashboard does not expose a campaign-management tab even though
campaign/template/consent endpoints exist. Queued campaigns remain queued
without an external dispatch worker. Do not tell staff that a scheduled
campaign has been sent unless delivery is confirmed by a configured provider.

The "active clients" headline and some dashboard aggregate lists may include
stale/soft-deleted records or be capped; treat them as operational summaries,
not audited financial or compliance reports.

### Permanent deletion vs admin soft-delete

Client self-service deletion performs identity verification and stages
cross-service cleanup. The admin Clients table's Delete action is a soft-delete
in the core route. Restoration and permanent purge endpoints exist outside
the main dashboard workflow; use only with an approved runbook, identity
verification, financial-record review, and backup. A soft-delete should not be
presented as proof that Firebase Auth, Firestore, or Cloudinary data has been
permanently erased.

Self-service preflight is exposed at
`GET /api/auth/account/deletion-requirements`; the authenticated deletion
request is `DELETE /api/auth/account`. Active memberships, pending checkout
payments, and known unconfirmed provider mandates block the request. The
deletion service rechecks linked membership and pending-payment state in its
Firestore claim transaction.

Account deletion does not cancel a membership as a substitute for the
member's cancellation action. Membership checkout is a one-time Flutterwave
payment; recurring provider cancellation is not implemented. Separate bank or
provider mandates require manual cancellation and cannot be verified by this
application.

## 9. Privacy, deletion, and retention

The public Privacy Policy says deletion aims to complete within 30 days. It
describes eligible account/profile, fitness, messages, notifications, and
uploaded personal files being removed, with transaction/order/accounting data
retained or anonymized where required. It also says the deletion audit retains
only operational status/timestamps/attempts and sanitized failure codes.

The code does not establish exact statutory retention durations. Have qualified
Zambian privacy/accounting counsel set retention schedules and review the
policy before asserting a fixed period. The current public policy itself
requests legal review and references Zambia's Data Protection Act No. 3 of
2021 where applicable.

Deletion is multi-step and designed to be idempotent/retryable. Verify that:

1. Identity was re-authenticated and the actor matches the account.
2. Access was disabled before cleanup.
3. Eligible user records, notification preferences/subscriptions, personal
   messages, and private uploads were cleaned.
4. Financial records were retained/anonymized according to approved policy.
5. Firebase Auth deletion/revocation was attempted and recorded.
6. Cloudinary asset cleanup status was checked and failures remain retryable.
7. Final state was reviewed without opening private data unnecessarily.

Do not claim provider-side recurring billing is cancelled merely because
Firebase Auth was deleted. The current membership flow is member-initiated per
renewal, but separately configured payment arrangements must be handled with
the provider.

The privacy and terms pages contain published contact details
`coach@combomaster.fit`, `+260 555 123456`, and Lusaka. A business owner must
verify these details and confirm the legal entity/address before they are
treated as official.

## 10. Tests, monitoring, backups, and release process

### Automated checks

The CI workflow installs Node dependencies and runs `node --check` across
backend JavaScript. It does not execute the Node test suite, run a frontend
build, perform deployment, or verify PHP when the optional `api/` directory
is absent. Run `npm test` locally/at release and add it to CI.

The last recorded focused upload/account-deletion verification from the
preceding implementation work was 6/6 focused tests passing. The last recorded
full backend run had 21 passing, 3 failing legacy smoke/subscription
assertions, and 1 skipped. Those results are historical; rerun the suite
against the release commit. No live Flutterwave transaction, Cloudinary
upload/dashboard check, real email/SMS delivery, or deployed-hosting test was
performed because provider credentials/account access were unavailable.

### Monitoring and alerts to establish

- Backend health, latency, request failure rate, and Firestore errors.
- Flutterwave verification/webhook failures and reconciliation backlog.
- Cloudinary storage/usage, failed upload/delete and cleanup retry counts.
- Account-deletion operations not completed within the policy target.
- Brevo reset email delivery failures and campaign provider delivery receipts.
- Session/auth failures and administrator privilege changes.

Ensure logs exclude credentials, passwords, Firebase tokens, full payment
details, and unnecessary personal/health information.

### Backups and recovery

No Firestore backup schedule, export retention, restore test, Cloudinary
versioning/backup policy, or documented RPO/RTO was found in the repository.
These must be set with the service owner before production handover. Assign an
owner, schedule automated backups/exports, encrypt and restrict access, test
restore to a non-production project, and document retention and recovery
objectives. A Git repository is not a backup of Firestore or media.

### Deployment

The checked-in Vercel rewrite points API traffic at the Render hostname, but
there is no checked-in deployment pipeline or hosting-account configuration.
Confirm the live frontend origin, Render service, health URL, custom domain,
TLS, environment variables, scaling/sleep behavior, logs, deploy/rollback
procedure, and responsible account owners. The repository CI workflow is a
syntax check, not a deployment approval or release pipeline.

## 11. Known gaps and recommended work

Prioritize these before presenting all dashboard features as operational:

1. **Plan assignment contract:** unify the admin catalog, assignment endpoint,
   member reads, seeder, and edit payload; add end-to-end member-visible tests.
2. **CI:** execute focused and full Node tests, and fail CI on regressions.
   Resolve the known legacy smoke/subscription failures.
3. **Notification reliability:** add a durable outbox/retry worker and
    monitoring for failed in-app notification writes if guaranteed delivery is
    required.
4. **Campaign operations:** add an admin UI and a reliable worker/queue for
   scheduled campaigns, idempotency, delivery result, and retry.
5. **Backups and incident response:** publish Firestore/media backup, restore,
   retention, RPO/RTO, escalation, and credential-rotation procedures.
6. **Financial operations:** implement and document an authorized refund and
   reconciliation workflow if required; preserve accounting records.
7. **Deletion operations:** test each partial-failure boundary with real
   Firebase/Cloudinary staging accounts; define the legal retention schedule
   and communicate delays beyond the 30-day target.
8. **Contact/legal details:** verify published contact details, business
   identity, privacy notice, terms, and retention periods with the owner and
   qualified counsel.
9. **Operational metrics:** correct soft-deleted client and booking date
   aggregates; label capped dashboard values.
10. **Frontend newsletter:** either wire the footer form to a consent-aware
   service or remove/disable it until a working endpoint exists.
11. **Deployment truth:** document and test the actual hosting account, domain,
    backup settings, environment owner, and rollback path.
12. **Screenshots:** capture authentic, non-sensitive screenshots from
    staging after the plan and upload flows are verified. No browser session
    or staging account was available for this handover; no screenshot has
    been fabricated.

## 12. Handover checklist

- [ ] Confirm legal business name, authorized owners, contact details, domain,
  hosting accounts, and billing owners.
- [ ] Rotate/issue per-environment `JWT_SECRET`, Firebase service account,
  Flutterwave, Cloudinary, Brevo, and messaging credentials via secret
  managers.
- [ ] Confirm Firebase project/database and least-privilege Firestore/admin
  access.
- [ ] Configure production origins, CORS, cookies/TLS, provider callbacks, and
  webhook verification.
- [ ] Verify Cloudinary private delivery, file policies, usage alerts, and
  retry operations.
- [ ] Test Flutterwave test-mode payment initiation, verification, webhook,
  duplicate notification, failed payment, and reconciliation.
- [ ] Run `npm test`; fix known failures; add tests to CI.
- [ ] Resolve plan assignment/edit mismatch and test client-visible results.
- [ ] Confirm account-deletion success, wrong password, unauthenticated,
  ownership, financial retention, file cleanup, partial failure, and safe
  retry scenarios.
- [ ] Define and test Firestore backup/restore and Cloudinary asset recovery.
- [ ] Review privacy/terms and statutory retention with qualified counsel.
- [ ] Provide support/admin runbooks, escalation ownership, and an incident
  contact path.
- [ ] Replace this handover's unverified items after checking production.
