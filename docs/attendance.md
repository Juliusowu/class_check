# Class attendance with GPS (Node.js + Supabase)

An Express + Nunjucks app that lets staff manage classes and sessions, and
lets students register their details and check in on their phones with
server-verified GPS.

## Quick start

Requires Node.js 22+.

```bash
npm install
cp .env.example .env   # fill in the values below
npm run db:migrate     # creates tables in Supabase and seeds the admin user
npm start              # http://127.0.0.1:5000/admin/login
```

### Environment

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Supabase **transaction pooler** connection string (port 6543). Used by the app at runtime. |
| `DIRECT_URL` | Supabase **direct** connection string (port 5432). Used by `npm run db:migrate`. |
| `DB_SSL` | Defaults to on for non-localhost URLs. Set `0` only for a local Postgres without TLS. |
| `APP_NAME` | Brand name shown in titles and the homepage (default `ClassCheck`). |
| `PUBLIC_BASE_URL` | Public origin used to build check-in links and QR codes, e.g. `https://attendance.example.org`. If empty, the request host is used. |
| `TRUST_PROXY` | Defaults to `1` so `req.ip` and protocol are correct behind Render/Railway/Fly. Set `0` locally if needed. |
| `SECRET_KEY` | Long random string for signing session cookies. **Set in production.** |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | First administrator, seeded only when `admin_users` is empty. |
| `CHECKIN_MAX_ACCURACY_M` | Reject phone GPS readings with a reported accuracy worse than this (default `100`). |
| `CHECKIN_GRACE_MINUTES` | Minutes after a session opens before a check-in is marked `Late` (default `15`). |
| `ATTENDANCE_RETENTION_DAYS` | Documented retention window for old attempt logs (default `90`). |
| `PORT` / `HOST` | Default `5000` / `0.0.0.0`. |
| `SESSION_COOKIE_SECURE` | Set `1` when served over HTTPS. |

**Local development without Supabase:** leave `DATABASE_URL` empty and the
server starts a local [PGlite](https://github.com/electric-sql/pglite) database
in `.pglite-data/` (git-ignored). This requires the dev dependency and is not
for production.

## Supabase setup

1. Create a Supabase project.
2. **Project Settings → Database → Connection string**:
   - `DATABASE_URL` = the pooler URI (port 6543), usually with `?sslmode=require`.
   - `DIRECT_URL` = the direct URI (port 5432).
3. Run `npm run db:migrate`. It applies `supabase/migrations/0001_attendance.sql`
   and creates the admin user from `ADMIN_USERNAME`/`ADMIN_PASSWORD`.
4. Keep the Supabase **anon key out of the browser** for this module. Row Level
   Security is enabled with **no policies** on every attendance table, so the
   anon/authenticated keys cannot read or write data even if exposed. The app
   connects as the table owner through `pg` and validates everything server-side.
5. Deploy the Express app to any HTTPS host (Render, Railway, Fly, etc.).
   Browser geolocation only works in a secure context (`https://` or
   `localhost`). Set `PUBLIC_BASE_URL`, `SECRET_KEY`, `ADMIN_PASSWORD`, and
   `SESSION_COOKIE_SECURE=1`.

## Data model

`supabase/migrations/0001_attendance.sql`:

- **classes** — name, venue, latitude, longitude, radius (20–5000 m), dates, active flag.
- **students** — name, phone, email, unique `student_code` per class,
  `consent_given_at`. Created and updated by the student's own check-in;
  staff cannot add students from the admin area.
- **sessions** — class, title, date, `opens_at`/`closes_at`, random 48-hex `checkin_token`.
- **attendance** — one row per student per session (`Present|Late|Absent|Excused`),
  method (`GPS|Manual`), checked-in time, coordinates, accuracy, distance, note, recorded_by.
- **attendance_attempts** — append-only audit log of every check-in attempt
  (including rejected ones), with IP, user agent and review metadata.
- **admin_users** — seeded administrator with a scrypt password hash.
- **session** — created automatically by `connect-pg-simple` for login sessions.

Coordinates are plain `double precision` and distance is computed with the
haversine formula in `src/geo.js`, so no PostGIS extension is required and the
suite can run against PGlite.

## How GPS check-in works

1. Admin opens a session and shares the link or QR code (`/checkin/<token>`).
2. The student enters their full name, student ID and optional phone/email,
   then taps **Check in with GPS**.
3. The browser calls `navigator.geolocation.getCurrentPosition({ enableHighAccuracy: true })`.
4. The page POSTs `{ full_name, student_code, phone, email, latitude,
   longitude, accuracy }` as JSON with the session's CSRF token. The student
   record is matched on student ID per class or created on first sign-in, and
   their details appear in the teacher's roster.
5. The server re-computes the distance and applies, in order:
   - already checked in → `Duplicate` (409)
   - before `opens_at` → `TooEarly` (422)
   - after `closes_at` → `TooLate` (422)
   - accuracy > `CHECKIN_MAX_ACCURACY_M` → `LowAccuracy` (422)
   - distance > class radius → `OutOfRange` (422)
   - otherwise `Present`, or `Late` after `CHECKIN_GRACE_MINUTES`
6. Every attempt is written to `attendance_attempts`. Rejected attempts appear in
   the session **Needs review** panel, where an admin can approve (records a
   manual `Present` with an audit note) or reject.

GPS readings are client-supplied and can be spoofed. The design mitigates this
with server-side distance, accuracy and time-window checks, rotating per-session
tokens, IP/user-agent logging and mandatory admin reasons for manual entries.
Higher-assurance options for later: per-session QR codes that rotate every few
minutes, or an SMS OTP to the student's phone.

## Routes

Admin (requires login session):

| Method | Path | Purpose |
|---|---|---|
| GET | `/admin/attendance` | Classes overview and stats |
| POST | `/admin/attendance/classes` | Create class |
| GET/POST | `/admin/attendance/classes/:id/edit`, `/classes/:id` | Edit class |
| POST | `/admin/attendance/classes/:id/delete` | Delete class (cascade) |
| GET | `/admin/attendance/classes/:id` | Class detail, students who signed in, sessions |
| POST | `/admin/attendance/classes/:id/students/:studentId/delete` | Remove student |
| POST | `/admin/attendance/classes/:id/sessions` | Create session (generates token) |
| GET | `/admin/attendance/classes/:id/report` | Attendance % report |
| GET | `/admin/attendance/classes/:id/report.csv` | CSV export of the report |
| GET | `/admin/attendance/sessions/:id` | Live roster, check-in link/QR, review queue |
| POST | `/admin/attendance/sessions/:id/mark` | Manual entry (reason required) |
| POST | `/admin/attendance/sessions/:id/attempts/:attemptId/approve` | Approve rejected attempt |
| POST | `/admin/attendance/sessions/:id/attempts/:attemptId/reject` | Reject attempt |
| GET | `/admin/attendance/sessions/:id/export.csv` | Session roster CSV |
| POST | `/admin/attendance/sessions/:id/delete` | Delete session |

Public:

| Method | Path | Purpose |
|---|---|---|
| GET | `/checkin/:token` | Student check-in page |
| POST | `/checkin/:token` | JSON check-in endpoint (CSRF + rate limited) |

Also: `GET /admin/login`, `POST /admin/login`, `POST /admin/logout`,
`GET /healthz`.

## Security and privacy

- CSRF tokens on every POST (form field `_csrf` or `X-CSRF-Token` header).
- Session cookies are `HttpOnly`, `SameSite=Lax`, and `Secure` when configured;
  the session is regenerated on login to prevent fixation.
- Login throttling with temporary lockout (`LOGIN_MAX_ATTEMPTS`,
  `LOGIN_LOCKOUT_SECONDS`); check-ins are throttled per IP + token.
- CSP, `X-Frame-Options: DENY`, `nosniff`, referrer policy, HSTS when HTTPS.
- Passwords hashed with scrypt (`src/auth.js`); no plaintext credentials stored.
- Consent timestamp stored on first accepted check-in; location is only used
  for the attendance check. The check-in link should still be shared only with
  the class, since anyone holding it can submit a check-in.
- Retention: old `attendance_attempts` rows are intended to be pruned after
  `ATTENDANCE_RETENTION_DAYS`; schedule a cleanup job if your policy requires
  hard deletion. Attendance records are kept for reporting.

## Tests

```bash
npm test
```

`tests/attendance.test.js` runs 13 tests against an in-memory PGlite Postgres:
haversine and rule ordering, auth, CSRF, class/session CRUD, student
self-registration at check-in, accepted and rejected GPS check-ins, late
detection, duplicate handling, manual entries, review approval, report
percentages, CSV exports and link building.
