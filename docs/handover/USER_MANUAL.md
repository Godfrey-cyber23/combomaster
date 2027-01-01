# ComboMaster Fitness User Manual

**Audience:** members and website visitors  
**Document status:** operating guide based on the checked-in application  
**Important:** payment, account, and privacy pages should be read alongside the current website terms and privacy policy.

## Contents

1. Getting started
2. Public website
3. Memberships, payments, and shop orders
4. Client dashboard
5. Account privacy and deletion
6. Notifications and support
7. Common issues

## 1. Getting started

ComboMaster Fitness is a fitness and coaching website. Visitors can browse
services, membership options, meal plans, transformations, and shop items.
Members sign in to use their dashboard. Dashboard access to member-only
features depends on the account's membership status.

Use a current browser with JavaScript and cookies enabled. Keep your password
private and use a unique password. Do not send passwords, payment credentials,
or identity documents through chat.

### Create an account or sign in

1. Open **Sign Up** to register with your name, email address, and password.
2. Use **Login** with the same email and password to return.
3. If you forget your password, open **Forgot Password** and follow the
   password-reset email instructions. Check spam/junk if it does not arrive.
4. If you cannot access the email address on the account, contact support
   using the contact page; support may request reasonable identity
   verification.

The public website also includes Home, About, Services/Training Programs,
Membership, Meal Plans, Shop, Transformations, Contact, Privacy, and Terms
pages. Some content and prices may be changed by an administrator.

## 2. Public website

- **Services and programs:** browse the listed training options and use the
  site's contact or booking flow for questions.
- **Meal Plans:** review general meal-plan information. A public page is not a
  personal nutrition prescription.
- **Transformations:** view published transformation stories and images.
- **Shop:** add listed products to the browser's cart and continue to checkout.
  The cart is stored in that browser, so switching devices or clearing browser
  storage may clear it.
- **Contact:** use the listed contact details or form. The site also embeds a
  third-party Tawk.to chat widget; its availability and response times depend
  on the operator.

The footer contains a newsletter email field, but the current website source
does not wire that form to a working subscription endpoint. Do not rely on it
to record marketing consent. Optional marketing consent can be managed in
Account Settings after signing in.

### Light and Dark Mode

Use the sun or moon button in the site header, or the theme button in either
dashboard, to switch between Light Mode and Dark Mode. The icon and label tell
you which mode the button will switch to. Your choice is saved in this browser
and follows you between public pages, dashboards, and sign-ins. Before you
choose a mode, the site follows your device's light/dark preference. The theme
only changes how the site looks; it does not change account data or site-wide
settings. If the choice does not update, refresh the page.

## 3. Memberships, payments, and shop orders

### Membership plans

The current server-side defaults are shown below. Administrators may change
the catalog, so confirm the displayed checkout price and currency before
paying.

| Plan | Monthly | Quarterly | Annual |
| --- | ---: | ---: | ---: |
| Starter | ZMW 350 | ZMW 945 | ZMW 3,360 |
| Premium | ZMW 475 | ZMW 1,280 | ZMW 4,560 |
| Elite | ZMW 600 | ZMW 1,620 | ZMW 5,760 |

Eligible accounts may start one seven-day trial. The trial is limited to one
per account. After a trial or paid period ends, member-only features may be
restricted until access is renewed. The current implementation does **not**
automatically charge a saved card or automatically renew memberships. A
renewal payment must be started by the member.

To start or renew:

1. Sign in and open **Payments** in the client dashboard, or choose a plan
   from the public membership page.
2. Select the plan/term and review the amount and ZMW currency.
3. Continue to Flutterwave and complete the available card or Zambian mobile
   money flow.
4. Return to the website and wait for the payment status to be verified. Do
   not repeat payment just because the browser took time to return; first
   check Payments or contact support with the transaction reference.

An eligible member can cancel membership from the dashboard. Cancellation
stops access at the end of the current trial or paid period; it does not
normally remove already-paid access immediately. If a separate payment
provider arrangement is ever shown to you, cancelling access in the ComboMaster
dashboard may not cancel that provider-side arrangement. Contact support and
the payment provider if you are unsure.

### Shop checkout and receipts

The shop catalog and prices are provided by the server, not trusted from a
browser-submitted cart. Checkout supports Flutterwave payment verification.
Orders and payment history may remain available to the business for accounting,
fulfilment, disputes, or legal obligations even if an account is later deleted.

Successful payment history can show a printable receipt in the dashboard.
This is not a promise that the receipt is a statutory tax invoice. No
self-service gateway refund workflow is documented in the application. For an
order or payment issue, contact support and include the transaction/reference
number; never send full card or mobile-money credentials.

## 4. Client dashboard

After signing in, use the dashboard sidebar. On a small screen, use the
dashboard's menu control to reveal the same sections.

### Profile & Overview

Review your profile, membership, upcoming booking, recent activity, and
weekday-specific plan information. Overview cards only show details that are
present in your saved account records. If your assigned plan is not scheduled
by weekday, the dashboard will not guess which session is today's workout.

### Notification centre

Select the bell beside the theme control. A badge shows the number of unread
in-dashboard notifications; it disappears when the count reaches zero. The
centre updates while the dashboard is open, normally within 30 seconds, and
notifications remain saved when you sign out and return.

- Select a notification to mark it read and open the related dashboard area.
- Use the check button to mark one item read, **Mark all as read** for the
  current inbox, or the trash button to delete an item.
- Use **Load more** to browse older notifications.
- Payment and account-security notices are essential and cannot be disabled.
  Settings can turn off optional coach-message, booking, and plan-assignment
  notices.

The centre is an in-app feature. It does not send email or SMS. Browser
desktop alerts for chat messages are a separate optional feature and depend
on the browser's notification permission; they are not a persistent push
service.

### Meal Plans

View a plan assigned by a coach when one is available. Use **Log** beside a
planned meal to record that specific meal; known calories are included and
unknown nutrition values are left blank. You can also log a custom meal and
remove meal logs. Today's total uses only meal entries recorded today. Meal
logs are records you enter; they are not clinical advice. If an assigned plan
is missing or looks outdated, contact your coach rather than creating
duplicate records.

### Workout Plans

View assigned workouts when available. Choose **Log this workout** to record
the actual duration, exercise sets and repetitions, optional weights, and
personal notes. The plan's targets are shown for reference; they are not
pre-filled as completed results. You can also record a custom workout and
remove a workout log. If your coach says a plan was assigned but it does not
appear, ask the coach/admin to verify the assignment.

### Goals & Weekly Report

Add a measurable goal with a target, unit, optional due date, and starting
progress. Use **Update progress** as you move toward it; reaching the target
marks it complete. The last-seven-days report counts saved workouts, active
training days, progress entries, completed goals, and coach messages. Missed
workouts are not counted because workout plans do not currently contain
dated schedules.

### Progress Tracking

Record weight, optional body-fat percentage, waist/chest/hip/arm/thigh
measurements, and a note. You can also upload a progress photo. The dashboard
shows recent entries and a weight chart. Progress photos are private,
authenticated uploads; sign in to view them. Use **Replace photo** or remove
options where shown. Do not use the progress feature for urgent medical advice.

### Payments

Review membership status, choose/start a plan, view payment history, and
cancel membership when the cancellation control is available. Successful
payment entries can provide a print action. If a transaction is pending or
failed, check the payment provider and dashboard before attempting another
payment.

### Bookings

Review bookings and their statuses. If a booking is missing, duplicated, or
has an incorrect date, contact support. A dashboard booking record is not
confirmation of availability unless its status says it has been confirmed.

### Messages

Use Messages to communicate with your coach. The dashboard refreshes message
state periodically. Browser notifications are optional desktop alerts and
depend on browser permission; they are not guaranteed email/SMS delivery.
Attachments are checked by the server and are limited to supported file types
and sizes. Avoid sending sensitive documents unless the coach has asked for
them and the channel is appropriate.

### Achievements

The dashboard does not award badges yet because it has no coach-verification
step for member-reported activity. This section says so rather than treating a
self-entered workout or goal as a verified achievement.

### Settings

Settings allow you to update supported profile information, upload or remove a
profile picture, and choose whether to receive optional promotional email.
Changing marketing preference does not stop essential account, booking, or
payment messages.

The **In-dashboard notification preferences** card controls optional
coach-message, booking, and meal/workout plan notifications. Saving those
choices does not change marketing consent, essential payment/security notices,
or enable email/browser push delivery.

Profile and progress images are processed through Cloudinary by the backend.
An upload is complete only after the server reports success. If it fails,
check the file type/size, retry, and do not assume a preview alone was saved.

## 5. Account privacy and deletion

### Request permanent deletion

1. Sign in and open **Account & Privacy**.
2. Wait for the membership and pending-payment check. If a membership is
   active, use **Payments** to cancel it first. A pending checkout must finish
   or expire before deletion can continue.
3. Select **Delete My Account**, review the data and financial-record notice,
   and re-authenticate with your current password or the Firebase sign-in
   provider.
4. In the final confirmation, type **DELETE** and confirm that you have no
   separate recurring payment arrangement or have cancelled it directly with
   the provider.
5. Submit and wait for the real server result. Accepted requests sign you out;
   some cleanup may continue in the background. If a cleanup step fails, the
   account remains blocked while support reviews and safely retries it.

Deletion removes eligible profile, fitness, progress, message, notification,
and file data. The service may retain or anonymize order/payment records,
invoices, transaction references, and a minimal sanitized deletion-operation
record where required for accounting, legal compliance, disputes, security,
or a safe retry. Deletion is separate from membership cancellation and does
not refund a paid period. ComboMaster checkout uses one-time Flutterwave
payments; the dashboard cannot cancel or verify a separate bank/provider
recurring mandate. If you have one, cancel it directly with that provider
before you proceed. An active membership, pending payment, or known
uncancelled provider mandate blocks the deletion request.

The Privacy Policy says the service aims to complete a request within 30 days.
The exact statutory/accounting retention periods have not been established in
the codebase; contact the company for case-specific information.

If you cannot sign in or need help with a failed request, contact
[coach@combomaster.fit](mailto:coach@combomaster.fit) or use the
[Contact page](/contact.html). The email address and phone displayed by the
website are code-published contact details and should be confirmed by the
business before relying on them.

## 6. Notifications and support

The notification bell shows persisted account and service events such as
membership/payment status, bookings, coach messages, and plan assignments.
Browser desktop notifications require permission and can be turned off in
your browser settings. No email/SMS notification delivery, scheduled reminder
worker, or remote web-push service is configured in the checked-in
application. Upcoming-expiry notices are created when the dashboard checks
your subscription within three days of its expiry; they are not a guaranteed
scheduled email or push reminder.

For support, use the contact page or the published email address. Include
your account email and a short description, but do not include passwords,
payment credentials, or unnecessary health information. For payment issues,
include only the transaction reference and amount/date.

## 7. Common issues

| Problem | What to try |
| --- | --- |
| Password reset email not received | Check spam/junk, verify the address, wait briefly, and request one new link. Contact support if it still fails. |
| Dashboard says membership is required | Check Payments for trial/paid status. Select a plan or contact support if a verified payment is not reflected. |
| Payment completed but dashboard is unchanged | Do not pay again immediately. Refresh Payments and contact support with the Flutterwave reference. |
| Plan does not appear | Ask the coach/admin to verify assignment; the plan editor and member-plan display currently use different storage shapes. |
| Photo or attachment does not upload | Use a supported type and size, check connectivity, retry, and report any request/error message. |
| Account deletion fails | Do not create another account to bypass the issue. Contact support; administrators can review the sanitized operation status and retry. |
| Cart disappears | The cart is browser-local. Restore the items and verify prices again at checkout. |

## Website-published contact details

The public privacy/terms pages currently list
[coach@combomaster.fit](mailto:coach@combomaster.fit), `+260 555 123456`, and
Lusaka. These values have not been independently verified as current business
contact information; confirm them with the business owner before use.
