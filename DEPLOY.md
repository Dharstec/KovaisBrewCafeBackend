# Deploying the POS upgrade (December 2026)

This release removes Stock, Targets, Attendance, Advance, Salary and Employees,
replaces admin e-mail OTP with username + password for everyone, and adds the
POS core: one-step checkout, card and split payments, dine-in / takeaway with
daily token numbers, voids with reasons, an audit trail, reprints marked
DUPLICATE, day close (Z report), reports, and receipt details per shop.

Three database migrations go with it. They run in two steps around the
backend deploy, so the shop never runs code that does not match the database.

| Migration | What it does | When |
|---|---|---|
| `2026-12-20_01_pos_core` | Adds columns and tables only. The old backend keeps working. | **Before** the new backend |
| `2026-12-20_02_archive_inventory_hr` | Moves the stock / HR tables, with all their rows, into the `archive` schema. Nothing is deleted. | **After** the new backend |
| `2026-12-20_03_drop_login_otp` | Drops the two unused OTP columns on `users`. | **After** the new backend |

Pick a quiet time (after closing). The whole thing takes a few minutes.

## 1. Back up the database

On the database server (or anywhere `pg_dump` can reach it):

```sh
pg_dump -Fc -h <host> -U <user> -d <database> -f kovais_before_pos_upgrade.dump
```

Check the file is not empty. Keep it until the new version has run a few days.
To restore: `pg_restore -c -h <host> -U <user> -d <database> kovais_before_pos_upgrade.dump`.

## 2. Apply the first migration

On the backend server, in this folder, with the production `.env` in place:

```sh
npm install                          # package-lock.json is not kept in git here
npm run migrate -- --status          # shows the three as pending
npm run migrate -- --to 2026-12-20_01
```

The running (old) backend is not affected.

## 3. Deploy the new backend

Restart it the way you do today (for example `pm2 restart <app>` or your
service manager). Then check:

```sh
curl https://kovaisbrewcafe.dharstec.com/api/health
```

Until step 5 is done it answers `503` with `"status": "schema-outdated"` and the
two pending migrations. That is expected. If anything else looks wrong, restore
the old backend: step 2 did not break it.

Optional settings in `.env` (all have defaults):

| Variable | Default | Meaning |
|---|---|---|
| `CORS_ORIGINS` | any origin | Comma-separated web origins allowed to call the API, e.g. `https://kovaisbrewcafe.dharstec.com` |
| `JWT_EXPIRES_IN` | `365d` | How long a sign-in lasts before signing in again, e.g. `12h`. A password change signs a user out everywhere at once, whatever this is. |
| `LOGIN_RATE_LIMIT` | `10` | Failed sign-ins allowed per address in 15 minutes |

`EMAIL_USER` and `EMAIL_PASS` are no longer used (there is no OTP e-mail) and
can be removed.

## 4. Deploy the new frontend

Build and publish it as you do today:

```sh
cd ../KovaisBrewFrontend
npm ci
npx ng build            # production build into dist/kovais-brew-frontend
```

Ask the tills to reload the page once (Ctrl+Shift+R) so they pick up the new version.

## 5. Apply the remaining migrations

```sh
npm run migrate                      # applies 02 and 03
npm run migrate -- --status          # all applied
curl https://kovaisbrewcafe.dharstec.com/api/health   # 200, "status": "ok"
```

## 6. Give admins a password

Admins used to sign in with an e-mail code and may never have had a password.
Set one from the server shell (it asks twice and does not echo):

```sh
npm run set-password -- <username-or-email>
```

Do this for each admin. Anyone can later change their own password under
**Settings → Password**; an admin can reset staff passwords under
**More → Users & Roles**.

## 7. Shop details on receipts

Sign in as admin, open **Settings → Receipt details**, and check the address,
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

* **Before step 5:** redeploy the old backend and frontend. Migration 01 only
  added things, so the old version runs as before.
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
