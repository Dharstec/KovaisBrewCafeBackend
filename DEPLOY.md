# Multi-café POS deployment

## Super Admin panel in version 1.0.3

Super Admin opens **Cafés** and **My account**. Use **Cafés → Outlets → Users**
for staff and roles or **Details** for outlet information and receipt text.
The platform login cannot view sales, operate tills or use printer settings.
Use an assigned outlet account for billing. Verify that an outlet admin can
sign in before upgrading a till previously run by the platform owner.

For a site already on 1.0.2 with all migrations applied, 1.0.3 has no additional
database migration. Back up the site, finish or hold open orders, replace and
restart all API processes, publish the matching web build and update desktop
clients together. Sign in again. Check that an old billing link takes the owner
back to **Cafés** and that an outlet account still opens **Billing**.

## Upgrade an existing multi-café installation to outlet controls

For sites with all six December 20 migrations applied, the only new migration is
`2026-12-22_01_outlet_access`. The existing Super Admin keeps their login.

1. Finish or hold open orders, pause access to the tills and back up the database.
   Check out the matching Gokul backend release. Run `npm run migrate -- --status`
   in its directory and confirm the database and pending changes.
2. Stop the previous API processes before running `npm run migrate`. Existing
   assignments are preserved. Each unassigned café admin keeps the first active
   outlet in that café, or its first disabled outlet if there are no active ones.
   These admins must sign in again. If any ordinary staff lack an outlet,
   the migration rolls back for review. Assign them to the correct outlet first.
3. Start every API process with the new code. Check that `/api/health` returns
   HTTP 200 and no pending migrations. Publish the contents of the matching
   web build's `browser/` folder, then update desktop clients to 1.0.3.
4. Verify outlet assignments in **Cafés → Outlets → Users** before reopening
   the tills. Do not run older API processes alongside this release.

Only the Super Admin can add, disable or enable outlets, edit shop and receipt
details, create roles, assign outlet admins and move users between outlets in
the same café. Use **Cafés → Outlets** for these actions. Disabling an outlet
blocks orders and staff access there, including existing sessions and reset links.
Bills, users and sales history stay intact. Restoring access requires a fresh
sign-in and an active café subscription. The Super Admin can still open the
platform panel if every outlet is disabled.

An outlet admin uses **Outlet staff → Add user** to create staff in the assigned
outlet. Staff at other outlets and administrator accounts are excluded. Changes
to device printer settings remain available at the till.

## Upgrade a running POS to the platform panel

Use the backend's production configuration and take a backup as described below.
All existing outlets, users and custom roles stay together as the original café.
If your existing outlets belong to unrelated customers, separate those records
before giving those customers access.

1. Get the updated backend and web builds from the Gokul branches. Check the database
   target and pending updates with `npm run migrate -- --status`.
2. For an older installation follow the full rollout below. Keep the tills paused
   until all migrations have run and administrator assignments are verified.
3. Restart **every** backend process with the new code. Deploy the new web build
   and install the updated desktop app. Allow the web origin and `kbc://app` if
   you restrict CORS. The API health endpoint should return HTTP 200 on a fully
   upgraded installation.
4. From the backend directory on the server run `npm run super-admin -- <owner-email>`.
   Enter a private password twice at the hidden prompts. A matching email is promoted
   in place and its previous sessions and reset links expire. Otherwise an account is
   created. A repeat run preserves the password and refuses to replace another owner.
5. Sign in with the owner email. **Cafés → Add café** creates a new business, outlet,
   receipt profile and first outlet administrator. **Manage** edits a plan or
   access date and suspends or restores café access. **Outlets** opens
   staff directories and outlet controls.
   Use an email to sign in when two cafés have a user with the same name.
6. Confirm each outlet admin and staff member sees only their assigned outlet.
   The Super Admin can manage multiple cafés. Save orders before changing
   accounts on a shared computer. Other tabs clear drafts and pending print
   choices on a switch.

The plan is a label for manual subscription tracking. No cards are charged.
An empty expiry permits ongoing use. Access runs through the selected date
on the database calendar, then staff sign-in and authenticated requests stop.
Suspension and expiry changes invalidate staff sessions. Restoring a suspended
café with a past expiry still requires a renewal. Access changes are recorded
in `platform_audit`. The protected owner can change their password in **My account**
or use email recovery when configured. Staff cannot issue a reset link for
the platform owner.

**Rollback caution** Once separate customers are onboarded, keep all
tenant-aware access checks in place. An older server allows administrators
to access all shops. Stop service and restore the matching backup if necessary.

## Review on a development Mac

Build with `npm run build -- --configuration local` in the frontend.
Run `npm run start:local` in the adjacent backend and open
[the local sign-in page](http://127.0.0.1:4270/login).
This mode accepts a local PostgreSQL host only and disables outgoing email.
Changes persist in the configured local database. The normal web and desktop
builds use the hosted API.

## Full POS upgrade for legacy installations

This release removes Stock, Targets, Attendance, Advance, Salary and Employees,
replaces admin e-mail OTP with username + password for everyone, adds password
reset links (by e-mail, or made by an admin), and adds the POS core: one-step checkout, card and split payments, dine-in / takeaway with
daily token numbers, voids with reasons, an audit trail, reprints marked
DUPLICATE, day close (Z report), reports, and receipt details per shop.

Seven database migrations go with it. They run in two steps around the
backend deploy, so the shop never runs code that does not match the database.

| Migration | What it does | When |
|---|---|---|
| `2026-12-20_01_pos_core` | Adds columns and tables only. The old backend keeps working. | **Before** the new backend |
| `2026-12-20_01_super_admin` | Adds the protected owner flag and one-owner limit. | **Before** the new backend |
| `2026-12-20_01_tenants` | Groups existing shops and users under the original café and enables platform subscriptions and auditing. | **Before** the new backend |
| `2026-12-20_02_archive_inventory_hr` | Moves the stock / HR tables, with all their rows, into the `archive` schema. Nothing is deleted. | **After** the new backend |
| `2026-12-20_03_drop_login_otp` | Drops the two unused OTP columns on `users`. | **After** the new backend |
| `2026-12-20_04_password_resets` | Adds the table for password reset links. Nothing else changes. | With 02 and 03 (any time is safe) |
| `2026-12-22_01_outlet_access` | Assigns previously unbound café admins and retires invalid staff reset links. | After password resets, before reopening tills |

Pick a quiet time (after closing). The whole thing takes a few minutes.

## 1. Back up the database

On the database server (or anywhere `pg_dump` can reach it):

```sh
pg_dump -Fc -h <host> -U <user> -d <database> -f kovais_before_pos_upgrade.dump
```

When PostgreSQL runs on the backend server itself, this is simpler and always
includes every table:

```sh
sudo -u postgres pg_dump -Fc kovais_brew_cafe > ~/kovais_before_pos_upgrade.dump
```

Check the file is not empty. Keep it until the new version has run a few days.
To restore: `pg_restore -c -h <host> -U <user> -d <database> kovais_before_pos_upgrade.dump`.

## 2. Apply the first migration and give admins a password

On the backend server, in this folder, with the production `.env` in place:

```sh
npm install                          # package-lock.json is not kept in git here
npm run migrate -- --status          # review pending changes
npm run migrate -- --to 2026-12-20_01_tenants
```

The running (old) backend is not affected.

If it stops with `must be owner of table …`, the database user in `.env` can
read and write the tables but does not own them (the `postgres` admin created
them), so it cannot change them. Make it the owner once, then run the
migration again. This changes no data, and the failed migration was rolled back.

```sh
APP_DB_USER=$(node -p 'require("dotenv").config(); process.env.POSTGRESQL_USER')
sudo -u postgres psql -d kovais_brew_cafe -v ON_ERROR_STOP=1 -v app="$APP_DB_USER" <<'SQL'
BEGIN;
SELECT format('ALTER TABLE public.%I OWNER TO %I', tablename, :'app')
  FROM pg_tables WHERE schemaname = 'public' AND tableowner <> :'app' \gexec
SELECT format('GRANT CREATE ON DATABASE %I TO %I', current_database(), :'app') \gexec
GRANT USAGE, CREATE ON SCHEMA public TO :"app";
COMMIT;
SQL
```

The `GRANT CREATE ON DATABASE` line is for migration 02, which creates the
`archive` schema.

Admins used to sign in with an e-mail code and may never have had a password.
Give each one a password now, so they can sign in as soon as the new backend
is up:

```sh
npm run set-password -- <username-or-email>
```

It first prints the user and database it found, then asks for the password
twice and shows nothing while you type (Backspace works; Ctrl+C cancels without
changing anything). It needs a real terminal: a normal ssh login is fine, but
when you pass the command on the `ssh` line itself, add `-t`.

## 3. Deploy the new backend

Only after step 2. On a database missing the first three migrations the new backend cannot
sign anyone in: the POS shows "Something went wrong" and the server log has
`column u.token_version does not exist`. If that happens, check the backup from step 1 and apply the missing pre-deployment migrations.

Restart it the way you do today (for example `pm2 restart <app>` or your
service manager). Then check:

```sh
curl https://kovaisbrewcafe.dharstec.com/api/health
```

Until step 5 is done it answers `503` with `"status": "schema-outdated"` and the
remaining pending migrations. That is expected. If anything else looks wrong, restore
the old backend: step 2 did not break it.

Optional settings in `.env` (all have defaults):

| Variable | Default | Meaning |
|---|---|---|
| `CORS_ORIGINS` | any origin | Comma-separated web origins allowed to call the API: the POS web address, e.g. `https://<POS web address>` (not the API address) |
| `JWT_EXPIRES_IN` | `365d` | How long a sign-in lasts before signing in again, e.g. `12h`. A password change signs a user out everywhere at once, whatever this is. |
| `LOGIN_RATE_LIMIT` | `10` | Failed sign-ins allowed per address in 15 minutes |
| `RESET_LINK_MINUTES` | `30` | How long an e-mailed reset link works |
| `RESET_LINK_ADMIN_HOURS` | `24` | How long a reset link made by an admin works |
| `FORGOT_RATE_LIMIT` | `5` | "Forgot password?" requests allowed per address in 15 minutes |

**Reset links by e-mail** need these in `.env` (without them, "Forgot password?"
says to ask an admin, and admins can still make links in Users & Roles):

| Variable | Example | Meaning |
|---|---|---|
| `APP_URL` | `https://<POS web address>` | The address staff open the POS at in the browser (the frontend). **Not** the API address `kovaisbrewcafe.dharstec.com`, which only serves the API. Links in e-mails start with it. |
| `EMAIL_USER` / `EMAIL_PASS` | already set | The Gmail account and app password the old OTP e-mails came from. Keep them: they now send reset links. |
| `EMAIL_HOST` / `EMAIL_PORT` / `EMAIL_FROM` | Gmail, 465 | Only for another mail server or sender name |

## 4. Deploy the new frontend

Build and publish it as you do today:

```sh
cd ../KovaisBrewFrontend
npm ci --legacy-peer-deps
npx ng build            # production build into dist/kovais-brew-frontend
```

Ask the tills to reload the page once (Ctrl+Shift+R) so they pick up the new version.

## 5. Apply the remaining migrations

```sh
cd ../KovaisBrewBackend
npm run migrate                      # includes the outlet access migration
npm run migrate -- --status          # all applied
curl https://kovaisbrewcafe.dharstec.com/api/health   # 200, "status": "ok"
```

## 6. Check that admins can sign in

Sign in with the username or e-mail and the password from step 2. Later, a
forgotten password is reset in one of these ways:

* **Forgot password?** on the sign-in page e-mails a link to the account's
  address (needs `APP_URL` and the e-mail settings above). Try it once with
  your own account.
* **Reset link** under **Outlet staff** lets an outlet admin help their own
  staff. A Super Admin can also issue links for outlet admins under **Users & roles**.
* `npm run set-password -- <username-or-email>` on the server.

Each link works once and signs the user out on every device. Anyone can change
their own password under **Settings → Password**.

## 7. Shop details on receipts

Sign in as Super Admin, open **Cafés → Outlets → Details**, and check the address,
phone, GSTIN and FSSAI licence number. The migration filled in the heading,
phone, thank-you line and Instagram handle from the old receipt, but **not the
address**: the database has `Coimbatore` for shop 1, so set it to
`Saravanampatti, Coimbatore` (or the full address) there.

## 8. Printers

Each till chooses how it prints under **Settings → Printer (this device)**:

* **Windows / Mac PC:** install the free Print Bridge from `print-bridge/`
  (see its README), choose *Print Bridge*, press *Check connection*, then *Test print*.
* **Android tablet:** install RawBT from the Play Store and choose *RawBT*.
* **Any other device:** *Browser print dialog* (add `--kiosk-printing` to the
  Chrome shortcut to skip the dialog).

## If something goes wrong

* **Before step 5 and before adding any new customers**, you can redeploy the previous backend and frontend.
* **After step 5:** each archived table can be moved back with
  `ALTER TABLE archive.<table> SET SCHEMA public;` (full instructions are at the
  top of `migrations/2026-12-20_02_archive_inventory_hr.sql`), or restore the
  backup from step 1.

## Checks before going live

Run these on a development machine, not on the production server:

```sh
npm test                                   # backend
(cd print-bridge && npm test)              # print bridge
(cd ../KovaisBrewFrontend && npx ng test --watch=false --browsers=ChromeHeadless)
```

The backend tests build and drop a database named `kovais_brew_cafe_test` on
whatever server `POSTGRESQL_HOST` points to. They refuse any database name that
does not end in `_test`, but they still belong on a local PostgreSQL.
