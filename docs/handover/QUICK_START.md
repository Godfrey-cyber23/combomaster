# ComboMaster Fitness Quick Start

This short guide covers common member actions and the first technical setup.
For full instructions and known limitations, see the User Manual and Project
Handover in this folder.

## Members

### Sign in

1. Open **Login** and enter the registered email and password.
2. Use **Forgot Password** if needed; follow the email link.
3. If dashboard access is restricted, open **Payments** and check membership
   status.

### Log your progress

- **Meal Plans:** log a planned meal individually or choose **Log Custom
  Meal**. Nutrition values are only recorded when you provide them or they are
  available in the assigned plan.
- **Workout Plans:** log the actual duration of a workout. Assigned sessions
  also let you record completed sets, repetitions, optional weights, and notes.
- **Progress Tracking:** record weight, optional body measurements, and a note;
  optionally upload a photo. Supported image formats are JPEG, PNG, WebP, and
  GIF; photo size limit is 5 MB.
- **Goals & Weekly Report:** create a target with a unit and optional due date,
  update progress, and review activity saved in the last seven days.
- **Messages:** select your coach conversation. Chat attachments are limited
  to 10 MB and supported formats; do not send passwords or payment details.

### Pay or cancel membership

Open **Payments**, review the selected plan, term, ZMW amount, and status
before paying through Flutterwave. Renewals are member-initiated; automatic
recurring billing is not implemented. Cancellation preserves access until the
current paid/trial end date.

### Delete your account

Open **Account & Privacy** and wait for the membership/payment check. Cancel an
active membership in Payments and wait for any pending checkout to finish or
expire. Choose **Delete My Account**, re-authenticate, then type **DELETE** and
confirm that any separate provider mandate is absent or cancelled directly
with its provider. The app uses one-time Flutterwave checkout and cannot cancel
or verify a separate recurring mandate. Accepted deletion signs you out;
required financial/order records may be retained or anonymized. If deletion
fails, contact [coach@combomaster.fit](mailto:coach@combomaster.fit).

### Use the notification centre

Select the bell beside the theme control. The badge shows unread in-dashboard
updates and refreshes about every 30 seconds while the dashboard is open.
Select an item to mark it read and open the relevant dashboard section; use
**Mark all as read**, the check/trash buttons, or **Load more** to manage the
list. In Settings, optional coaching, booking, and plan notices can be
disabled. Essential payment/security notices remain on. This centre does not
send email, SMS, or remote browser push.

## Administrators

- Use the Admin Dashboard sections for Clients, Bookings, Messages, plans,
  Payments, Subscriptions, Account Deletions, Website Content & Images, and
  Settings.
- The Clients **Delete** action is a soft-delete. It is not proof of permanent
  Firebase/Firestore/Cloudinary removal.
- Retry failed deletion or Cloudinary cleanup from the corresponding status
  panels; verify completion before closing a case.
- Assign plans to a member from the plan-management workflow. The client
  dashboard adapts saved plan items for display; catalog records do not define
  dated workout schedules.
- Campaign endpoints exist, but no admin campaign tab or scheduled dispatch
  worker is present. `stub` email/SMS providers do not deliver.
- The notification bell shows persisted member, booking, message, payment,
  order, subscription, and operational events. Use item actions to mark read
  or delete, **Mark all as read**, and **Load more**. Administrator-specific
  optional alert categories are in **Settings**; essential payment/security
  alerts remain enabled.

## Developers: local setup

Requirements: Node.js (CI uses Node 24), npm, and access to a development
Firestore project for backend flows.

```bash
npm install
cp .env.example .env
# Set required credentials in the ignored local .env; never commit secrets.
npm start
```

The backend listens on port `3000` unless `PORT` is set. Use `npm run dev` for
watch mode and `npm test` to run the backend test suite. Set Cloudinary and
Flutterwave credentials only in a private local/staging environment when
testing those integrations.

## Critical handover notes

- The Vercel rewrite points `/api/*` to a Render hostname, but production
  hosting ownership/configuration was not verified.
- No production credentials, live provider tests, backup schedule, restore
  test, or authentic UI screenshots were available for this guide.
- The current CI performs syntax checks and does not run `npm test`.
- See [Project Handover](./PROJECT_HANDOVER.md) and
  [Cloudinary setup](../CLOUDINARY_UPLOADS.md) before deployment or
  destructive operations.
