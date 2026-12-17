# ClassCheck — GPS Class Attendance

A standalone class-attendance app: create classes and sessions, share a
check-in link, and let students sign in with their details and a
server-verified GPS location from their own phones.

## Features

- Public homepage describing the product, with a direct link to admin sign-in.
- Admin sign-in with hashed passwords, login throttling and CSRF protection.
- Classes with a venue, GPS radius (20–5000 m) and optional dates.
- Student self-registration at check-in: students enter their name, student
  ID and contact details, which become the class roster that staff can view
  and export. Teachers never add students manually.
- Sessions with an open/close window and a shareable check-in link + QR code.
- Mobile-first student check-in page using browser geolocation.
- Server-side geofence check (haversine), accuracy threshold, time windows,
  late detection, duplicates and a full attempt audit log.
- Review queue for rejected attempts (approve/reject with audit trail).
- Manual attendance entries that require a reason.
- Attendance percentage reports and CSV exports.
- Responsive, accessible UI with no external assets or map API keys.

## Tech stack

- **Node.js 22+**, Express, Nunjucks, `express-session` (Postgres session store
  via `connect-pg-simple`), `pg`.
- **Supabase Postgres** (plain SQL migrations in `supabase/migrations/`).
- **qrcode** for session QR codes.
- Tests: `node --test`, `supertest`, in-memory `@electric-sql/pglite`.

## Quick start

```bash
npm install
cp .env.example .env      # fill in Supabase + admin values
npm run db:migrate        # apply SQL migrations and seed the admin user
npm start                 # http://127.0.0.1:5000/
```

**No Supabase yet?** Leave `DATABASE_URL` empty and run `npm start`: the app
falls back to a local PGlite database in `.pglite-data/` (development only).
Set `ADMIN_USERNAME` / `ADMIN_PASSWORD` in `.env` first.

### Supabase setup

1. Create a **new, dedicated** Supabase project for this app.
2. **Project Settings → Database → Connection string**:
   - `DATABASE_URL` — transaction pooler URI (port 6543), normally with
     `?sslmode=require`. Used by the app at runtime.
   - `DIRECT_URL` — direct URI (port 5432). Used by `npm run db:migrate`.
3. Run `npm run db:migrate`.
4. Row Level Security is enabled with **no policies** on every attendance
   table, so Supabase anon/authenticated keys cannot read or write data. The
   Express server connects as the table owner via `pg` and does all validation
   server-side. Keep the anon key out of this app.
5. Deploy the app to its own HTTPS host (Render, Vercel, Railway, Fly, etc.)
   and set `PUBLIC_BASE_URL`, `SECRET_KEY`, `ADMIN_PASSWORD`, and
   `SESSION_COOKIE_SECURE=1`. Browser geolocation requires HTTPS (or
   `localhost`).

### Deploying on Render

The repo includes `render.yaml`, so the Express app runs as a normal Render Web
Service using `npm start`.

1. In Render, click **New → Blueprint** and select the GitHub repo
   (`Juliusowu/class_check`). Keep the detected `classcheck` service.
2. When prompted, provide:
   - `DATABASE_URL` — Supabase **transaction pooler** URI (port 6543,
     `?sslmode=require`, password URL-encoded with `%40` for `@`)
   - `ADMIN_PASSWORD` — password for the seeded `admin` account

   `SECRET_KEY` is generated automatically. `NODE_ENV=production`, `DB_SSL=1`,
   `SESSION_COOKIE_SECURE=1` and `TRUST_PROXY=1` are already set by the
   Blueprint.
3. Deploy. On boot the app applies `supabase/migrations/` and seeds the admin
   user (both idempotent), then listens on Render's `PORT`.
4. After the first deploy, optionally set `PUBLIC_BASE_URL` to the Render URL
   (e.g. `https://classcheck.onrender.com`) so QR/check-in links always use the
   public domain. If unset, links use the request host.
5. Health check: Render checks `GET /healthz`, which returns `{"ok":true}`.

Use a **dedicated Supabase project** for ClassCheck. Its tables (`admin_users`,
`classes`, `students`, `sessions`, `attendance`, `attendance_attempts`) are
unqualified, so sharing a database with another app that also has `admin_users`
or `sessions` would mix data. Set the Supabase project's region close to the
Render region (`frankfurt`) for low latency.

Sessions are stored in Postgres via `connect-pg-simple`, so admin logins survive
Render restarts and free-tier spin-downs. On the free plan the service sleeps
after inactivity; the first request may take 30–60 seconds to wake it.

## Deploying on Vercel

The repo includes a serverless entrypoint (`api/index.js`) and `vercel.json`,
so the Express app runs as a Vercel Node function.

1. Import the GitHub repo into Vercel.
2. Add these **Production** environment variables:

   | Variable | Value |
   |---|---|
   | `DATABASE_URL` | Supabase **transaction pooler** URI (port 6543, `?sslmode=require`) |
   | `SECRET_KEY` | Long random string |
   | `ADMIN_USERNAME` / `ADMIN_PASSWORD` | Initial admin credentials |
   | `SESSION_COOKIE_SECURE` | `1` |
   | `PUBLIC_BASE_URL` | `https://your-project.vercel.app` (or custom domain) |
   | `TRUST_PROXY` | `1` |

3. Redeploy. Migrations and the admin seed run automatically on the first
   request (they are idempotent).

The local PGlite fallback is disabled on Vercel because serverless filesystems
are ephemeral — `DATABASE_URL` is required. Sessions are stored in Postgres via
`connect-pg-simple`, so logins work across function instances. In-memory login
and check-in rate limits are per warm instance and therefore best-effort.

## How GPS check-in works

1. Admin creates a session and shares the link or QR code (`/checkin/<token>`).
2. Student enters their full name, student ID and optional phone/email, then
   taps **Check in with GPS**. The first check-in creates their record in the
   class roster; returning students match on student ID.
3. Browser requests high-accuracy geolocation and POSTs
   `{ full_name, student_code, phone, email, latitude, longitude, accuracy }`
   with the CSRF token.
4. Server re-computes distance and applies rules in order:
   - already checked in → `Duplicate` (409)
   - before `opens_at` → `TooEarly` (422)
   - after `closes_at` → `TooLate` (422)
   - accuracy worse than `CHECKIN_MAX_ACCURACY_M` → `LowAccuracy` (422)
   - farther than the class radius → `OutOfRange` (422)
   - otherwise `Present`, or `Late` after `CHECKIN_GRACE_MINUTES`
5. Every attempt is written to `attendance_attempts`. Rejected attempts show
   up in the session **Needs review** panel for admin approval/rejection.

Browser GPS can be spoofed. Mitigations: server-side distance/accuracy/time
checks, rotating per-session tokens, IP/user-agent logging and mandatory notes
for manual entries. Later options: rotating QR codes or SMS OTP.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `APP_NAME` | `ClassCheck` | Brand name in titles and the homepage |
| `PORT` / `HOST` | `5000` / `0.0.0.0` | Bind address |
| `SECRET_KEY` | random per process | Session cookie signing key — set in production |
| `SESSION_COOKIE_SECURE` | `0` | Set `1` behind HTTPS |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | `admin` / `admin123` | Seeded only when `admin_users` is empty |
| `LOGIN_MAX_ATTEMPTS` / `LOGIN_LOCKOUT_SECONDS` | `5` / `900` | Login throttling |
| `DATABASE_URL` | empty | Supabase pooler URI; empty → local PGlite fallback |
| `DIRECT_URL` | empty | Direct URI for migrations |
| `DB_SSL` | on for non-localhost | TLS for Postgres |
| `PUBLIC_BASE_URL` | request host | Origin used in check-in links/QR codes |
| `TRUST_PROXY` | `1` | Trust reverse-proxy headers for IP/protocol |
| `CHECKIN_MAX_ACCURACY_M` | `100` | Maximum accepted GPS accuracy error |
| `CHECKIN_GRACE_MINUTES` | `15` | Grace period before a check-in is `Late` |
| `ATTENDANCE_RETENTION_DAYS` | `90` | Documented attempt-log retention window |

## Routes

Public:

| Method | Path | Purpose |
|---|---|---|
| GET | `/` | Homepage |
| GET | `/healthz` | Health check |
| GET | `/checkin/:token` | Student check-in page |
| POST | `/checkin/:token` | JSON check-in endpoint (CSRF + rate limited) |

Admin (session required unless noted):

| Method | Path |
|---|---|
| GET/POST | `/admin/login` (public sign-in page) |
| POST | `/admin/logout` |
| GET | `/admin` (redirects to login or classes) |
| GET | `/admin/attendance` |
| POST | `/admin/attendance/classes` |
| GET/POST | `/admin/attendance/classes/:id/edit`, `/admin/attendance/classes/:id` |
| POST | `/admin/attendance/classes/:id/delete` |
| GET | `/admin/attendance/classes/:id` |
| POST | `/admin/attendance/classes/:id/students/:studentId/delete` |
| POST | `/admin/attendance/classes/:id/sessions` |
| GET | `/admin/attendance/classes/:id/report` · `.../report.csv` |
| GET | `/admin/attendance/sessions/:id` |
| POST | `/admin/attendance/sessions/:id/mark` |
| POST | `/admin/attendance/sessions/:id/attempts/:attemptId/approve` · `/reject` |
| GET | `/admin/attendance/sessions/:id/export.csv` |
| POST | `/admin/attendance/sessions/:id/delete` |

## Project structure

```
render.yaml            Render Blueprint (web service, health check, env vars)
api/index.js           Vercel serverless entrypoint
vercel.json            Vercel rewrites + bundled templates/assets/migrations
src/server.js          Express app factory, auth routes, boot entry
src/attendance.js      Admin + public attendance routers
src/geo.js             Haversine distance and check-in rules
src/datetime.js        Africa/Accra date/time parsing and formatting
src/db.js              pg/PGlite adapter and migration runner
src/config.js          Environment configuration
src/auth.js            scrypt password hashing, login limiter, requireAdmin
src/validation.js      Shared input validation helpers
supabase/migrations/   SQL schema + RLS
views/                 Nunjucks templates (home, admin, check-in, errors)
public/                CSS + progressive-enhancement JS
scripts/migrate.js     `npm run db:migrate`
tests/attendance.test.js
docs/attendance.md     Detailed reference (privacy, retention, security)
```

## Tests

```bash
npm test
```

13 tests run against an in-memory PGlite Postgres: geo math and rule ordering,
auth, CSRF, class/session CRUD, student self-registration through check-in,
accepted/rejected GPS check-ins, late detection, duplicates, manual entries,
review approval, report percentages, CSV exports and link building.

## Privacy and security

- CSRF tokens on every POST (`_csrf` field or `X-CSRF-Token` header).
- `HttpOnly`, `SameSite=Lax`, `Secure` (configurable) session cookie; session
  regenerated on login.
- CSP, `X-Frame-Options: DENY`, `nosniff`, referrer policy, HSTS when HTTPS,
  restrictive `Permissions-Policy`.
- Consent timestamp stored on first check-in; location used only for the
  attendance check.
- Check-in pages list student names for selection — share links only with the
  class.
- Retention: prune `attendance_attempts` after `ATTENDANCE_RETENTION_DAYS` if
  your policy requires hard deletion; attendance records are kept for reports.
