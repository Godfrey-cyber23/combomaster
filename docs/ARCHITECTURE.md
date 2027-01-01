# Architecture

## Application boundaries

- `frontend/public/` contains public HTML pages and browser assets.
- `backend/server.js` is the Node.js process entry point.
- `backend/src/app.js` configures Express, the health endpoint, static files, and the API boundary.
- `backend/src/` contains Firebase Admin initialization and the API routes.
- Cloud Firestore is the active database. `firestore.indexes.json` is the deployed query-index source; `database/migrations/` contains historical MySQL schema only.
- `storage/` contains runtime-only logs and uploads and is never publicly served.
- `legacy/php-api/` is retained for migration reference and must not receive new features.

## Frontend theme architecture

- Every public page and dashboard loads [`theme.js`](../frontend/public/assets/js/theme.js) and [`theme.css`](../frontend/public/assets/css/theme.css) from the document head.
- `theme.js` is the only theme state controller. It migrates older preference keys to `cm-theme`, applies the active theme to `html[data-theme]` and the body, handles cross-tab updates, and synchronizes toggle controls. It follows the operating-system preference until a user chooses a mode.
- `theme.css` is the source of semantic design tokens for both palettes. Page styles and dynamic dashboard components should use tokens such as `--bg-base`, `--bg-card`, `--text-main`, `--text-muted`, `--border-color`, and `--gold` rather than defining another palette.
- Theme toggles use `data-theme-toggle`. Components needing to redraw after a switch can listen for `theme:change`; Chart.js defaults and existing chart scales are synchronized by the controller.
- The stored choice is local to the browser and persists across page navigation and logout. It does not configure a site-wide administrator theme.

## Production boundary

The browser is an untrusted client. It may display state and submit requests, but it must not decide identity, roles, ownership, prices, or payment status. The Node API and Firestore are authoritative for those decisions.

## API and authentication

- The browser and API share the Node server origin; browser API requests use `/api` and an HttpOnly, SameSite=Strict JWT cookie.
- Register with `POST /api/auth/register`, sign in with `POST /api/auth/login`, inspect the current account with `GET /api/auth/me`, and end its session with `POST /api/auth/logout`.
- Client-specific data is scoped to the authenticated account under `/api/client`. Administrator endpoints are under `/api/admin` and check the account role in Firestore on every request.
- The admin dashboard reads clients, bookings, messages, verified shop orders, sales, subscription plans and subscription/payment records from `/api/admin`; program records and business settings are persisted in Firestore. Payment state is changed only after Flutterwave verification.
- Admins and coaches share role-protected site-content CRUD at `/api/admin/content`. Uploads to `/api/admin/uploads` and `/api/admin/plans/upload` are server-side Cloudinary uploads; the API records Cloudinary identifiers and metadata in `uploaded_assets` and links them to content or plans in Firestore. Public website assets use secure Cloudinary delivery. Member avatars, progress photos, and chat attachments use authenticated Cloudinary delivery through ownership-checked API routes with short-lived download URLs. Old `/api/media/:filename` and local chat/plan files remain read-only compatibility paths for pre-existing uploads.
- The admin communications and operations routers are mounted alongside the core admin router at `/api/admin`; each router enforces administrator authentication. Campaign sends honor the latest per-channel consent record. Scheduled campaigns remain queued until an external scheduling worker dispatches them.
- Site content uses typed records rather than executable HTML: staff can update existing page headings, paragraphs, and image elements, add/remove content blocks, and manage the shop and meal-plan catalogs. Layout and navigation remain code-owned.
- The first public content request or content-editor visit initializes Firestore catalogs from the current frontend shop and meal-plan defaults. Shop checkout calculates prices from this server-side catalog. Image uploads accept signature-checked JPEG, PNG, WebP, or GIF up to 5 MB. Chat supports validated images, PDF, text, ZIP, MP3, OGG, WebM, and MP4 up to 10 MB. Cloudinary API credentials are server-only. Configure `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, and `CLOUDINARY_API_SECRET` before enabling uploads; see [CLOUDINARY_UPLOADS.md](CLOUDINARY_UPLOADS.md).
- Collections include `users`, `client_profiles`, `progress_entries`, `meal_logs`, `workout_logs`, `fitness_goals`, `bookings`, `messages`, `site_content`, `shop_orders`, `subscription_plans`, `subscriptions`, `subscription_payments`, `coaching_programs`, and `business_settings`. Workout logs can retain actual exercise results and use idempotent create keys. Measurable fitness goals are scoped to their authenticated member. Member plan reads adapt current `plan_assignments` and catalog `plans.items` while retaining support for older member-specific meal/workout plan collections. Subscription prices and enabled plans are stored in Firestore. Trial creation and verified Flutterwave payment activation update the subscription and member record transactionally. Flutterwave subscription renewals use member-initiated checkout; automatic recurring billing is not assumed.
- Member badge awarding remains disabled until a coach verification workflow is implemented; the application does not represent self-reported activity as verified achievement.
- Required registration consent is timestamped on the user record; optional email marketing consent is stored as append-only `consent_records` and can be changed by the member. Role-scoped in-app notifications are persistent and updated by supported application events; scheduled reminders, email delivery from a configured provider, and remote browser push delivery are not configured.
- Public legal pages are `/privacy.html` and `/terms.html`. They use verified project contact details and explicitly call for legal review.
- Configure `FIREBASE_PROJECT_ID` and `FIREBASE_SERVICE_ACCOUNT_PATH` in the private `.env`, deploy indexes from `firestore.indexes.json`, and verify with `npm --prefix backend run check:db`. Set a unique random `JWT_SECRET` of at least 32 characters for production and serve the app over HTTPS.
