/**
 * Class attendance with GPS verification.
 *
 * Admin routes live under /admin/attendance (session-authenticated).
 * The student check-in flow is public but token-scoped under /checkin/:token.
 */

import crypto from "node:crypto";
import express from "express";
import QRCode from "qrcode";

import { requireAdmin } from "./auth.js";
import { LoginLimiter } from "./auth.js";
import {
  classifyCheckin,
  haversineMeters,
  parseCoordinates,
} from "./geo.js";
import {
  formatDateTime,
  parseLocalDateTime,
  sessionState,
} from "./datetime.js";
import {
  cleanText,
  isValidEmail,
  parseIsoDate,
  parseNonNegativeInt,
} from "./validation.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MANUAL_STATUSES = ["Present", "Late", "Absent", "Excused"];

const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const isUuid = (value) => UUID_RE.test(String(value ?? ""));

function generateToken() {
  return crypto.randomBytes(24).toString("hex");
}

function absoluteUrl(req, config, pathname) {
  const base = config.publicBaseUrl || `${req.protocol}://${req.get("host")}`;
  return `${base}${pathname}`;
}

function csvEscape(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return `"${text.replaceAll('"', '""')}"`;
}

function sendCsv(res, filename, header, rows) {
  const lines = [header, ...rows].map((row) => row.map(csvEscape).join(","));
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  // BOM so Excel opens UTF-8 names correctly.
  res.send(`\uFEFF${lines.join("\r\n")}\r\n`);
}

function parseClassForm(body) {
  const errors = [];
  const name = cleanText(body.name, 120);
  const venueName = cleanText(body.venue_name, 160);
  const latitude = Number(String(body.latitude ?? "").trim());
  const longitude = Number(String(body.longitude ?? "").trim());
  const radius = parseNonNegativeInt(body.radius_m, "Radius", 5000);
  const startsOn = body.starts_on ? parseIsoDate(body.starts_on, "Start date") : { value: null, error: null };
  const endsOn = body.ends_on ? parseIsoDate(body.ends_on, "End date") : { value: null, error: null };

  if (!name) errors.push("Class name is required.");
  if (!venueName) errors.push("Venue name is required.");
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    errors.push("Latitude must be between -90 and 90.");
  }
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    errors.push("Longitude must be between -180 and 180.");
  }
  if (radius.error) errors.push(radius.error);
  if (radius.value !== null && radius.value < 20) errors.push("Radius must be at least 20 metres.");
  if (startsOn.error) errors.push(startsOn.error);
  if (endsOn.error) errors.push(endsOn.error);
  if (startsOn.value && endsOn.value && endsOn.value < startsOn.value) {
    errors.push("End date cannot be before the start date.");
  }

  return {
    errors,
    value: {
      name,
      venueName,
      latitude,
      longitude,
      radiusM: radius.value ?? 150,
      startsOn: startsOn.value,
      endsOn: endsOn.value,
      active: body.active === "on" || body.active === "1" || body.active === "true",
    },
  };
}

function parseSessionForm(body) {
  const errors = [];
  const title = cleanText(body.title, 120) || "Class session";
  const date = parseIsoDate(body.session_date, "Session date");
  const opens = parseLocalDateTime(body.opens_at, "Check-in opening time");
  const closes = parseLocalDateTime(body.closes_at, "Check-in closing time");

  if (date.error) errors.push(date.error);
  if (opens.error) errors.push(opens.error);
  if (closes.error) errors.push(closes.error);
  if (opens.value && closes.value && closes.value <= opens.value) {
    errors.push("Check-in must close after it opens.");
  }
  return {
    errors,
    value: { title, date: date.value, opensAt: opens.value, closesAt: closes.value },
  };
}

/** Validate the details a student enters on the public check-in page. */
function parseStudentDetails(body) {
  const fullName = cleanText(body.full_name, 120);
  const studentCode = cleanText(body.student_code, 40).toUpperCase();
  const phone = cleanText(body.phone, 40);
  const email = cleanText(body.email, 160);

  if (!fullName) return { error: "Enter your full name.", value: null };
  if (!studentCode) return { error: "Enter your student ID.", value: null };
  if (email && !isValidEmail(email)) {
    return { error: "Enter a valid email address or leave it blank.", value: null };
  }
  return {
    error: null,
    value: { fullName, studentCode, phone: phone || null, email: email || null },
  };
}

/** Shared queries used by several pages. */
async function loadClass(db, classId) {
  if (!isUuid(classId)) return null;
  return db.one(
    `select id, name, venue_name, latitude, longitude, radius_m,
            starts_on::text as starts_on, ends_on::text as ends_on,
            active, created_at
       from classes where id = $1`,
    [classId]
  );
}

async function loadSession(db, sessionId) {
  if (!isUuid(sessionId)) return null;
  return db.one(
    `select se.id, se.class_id, se.title, se.session_date::text as session_date,
            se.opens_at, se.closes_at, se.checkin_token, se.created_at,
            c.name as class_name, c.venue_name, c.latitude, c.longitude,
            c.radius_m
       from sessions se
       join classes c on c.id = se.class_id
      where se.id = $1`,
    [sessionId]
  );
}

async function classStudents(db, classId) {
  return db.many(
    `select s.*,
            (select count(*) from attendance a where a.student_id = s.id)::int as checkin_count
       from students s
      where s.class_id = $1
      order by lower(s.full_name), s.student_code`,
    [classId]
  );
}

async function classSessions(db, classId) {
  return db.many(
    `select se.id, se.class_id, se.title, se.session_date::text as session_date,
            se.opens_at, se.closes_at, se.checkin_token, se.created_at,
            (select count(*) from students s where s.class_id = se.class_id)::int as student_count,
            (select count(*) from attendance a
              where a.session_id = se.id and a.status in ('Present', 'Late'))::int as present_count
       from sessions se
      where se.class_id = $1
      order by se.opens_at desc`,
    [classId]
  );
}

/** Admin router factory. */
export function adminRouter({ config, db }) {
  const router = express.Router();
  router.use(requireAdmin);

  router.get(
    "/",
    asyncRoute(async (req, res) => {
      const classes = await db.many(
        `select c.id, c.name, c.venue_name, c.latitude, c.longitude, c.radius_m,
                c.starts_on::text as starts_on, c.ends_on::text as ends_on,
                c.active, c.created_at,
                (select count(*) from students s where s.class_id = c.id)::int as student_count,
                (select count(*) from sessions se where se.class_id = c.id)::int as session_count,
                (select count(*) from sessions se
                  where se.class_id = c.id and se.session_date = current_date)::int as today_count
           from classes c
          order by c.active desc, lower(c.name)`
      );
      const stats = await db.one(
        `select
           (select count(*) from classes where active)::int as active_classes,
           (select count(*) from students)::int as students,
           (select count(*) from sessions where session_date = current_date)::int as today_sessions,
           (select count(*) from attendance
             where checked_in_at >= date_trunc('day', now()))::int as today_checkins`
      );
      res.render("admin/attendance/index.html", {
        title: "Attendance",
        classes,
        stats,
        now: new Date(),
      });
    })
  );

  router.post(
    "/classes",
    asyncRoute(async (req, res) => {
      const { errors, value } = parseClassForm(req.body);
      if (errors.length) {
        req.flash("error", errors[0]);
        return res.redirect("/admin/attendance");
      }
      const created = await db.one(
        `insert into classes
           (name, venue_name, latitude, longitude, radius_m, starts_on, ends_on, active)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         returning id`,
        [
          value.name,
          value.venueName,
          value.latitude,
          value.longitude,
          value.radiusM,
          value.startsOn,
          value.endsOn,
          value.active,
        ]
      );
      req.flash("success", `“${value.name}” was created.`);
      res.redirect(`/admin/attendance/classes/${created.id}`);
    })
  );

  router.get(
    "/classes/:id/edit",
    asyncRoute(async (req, res, next) => {
      const klass = await loadClass(db, req.params.id);
      if (!klass) return next();
      res.render("admin/attendance/class_edit.html", {
        title: `Edit ${klass.name}`,
        klass,
        values: klass,
        errors: [],
      });
    })
  );

  router.post(
    "/classes/:id",
    asyncRoute(async (req, res, next) => {
      const klass = await loadClass(db, req.params.id);
      if (!klass) return next();
      const { errors, value } = parseClassForm(req.body);
      if (errors.length) {
        return res.status(422).render("admin/attendance/class_edit.html", {
          title: `Edit ${klass.name}`,
          klass,
          values: {
            ...klass,
            name: req.body.name,
            venue_name: req.body.venue_name,
            latitude: req.body.latitude,
            longitude: req.body.longitude,
            radius_m: req.body.radius_m,
            starts_on: req.body.starts_on,
            ends_on: req.body.ends_on,
            active: req.body.active === "on",
          },
          errors,
        });
      }
      await db.query(
        `update classes
            set name = $1, venue_name = $2, latitude = $3, longitude = $4,
                radius_m = $5, starts_on = $6, ends_on = $7, active = $8
          where id = $9`,
        [
          value.name,
          value.venueName,
          value.latitude,
          value.longitude,
          value.radiusM,
          value.startsOn,
          value.endsOn,
          value.active,
          klass.id,
        ]
      );
      req.flash("success", "Class details updated.");
      res.redirect(`/admin/attendance/classes/${klass.id}`);
    })
  );

  router.post(
    "/classes/:id/delete",
    asyncRoute(async (req, res, next) => {
      const klass = await loadClass(db, req.params.id);
      if (!klass) return next();
      await db.query("delete from classes where id = $1", [klass.id]);
      req.flash("success", `“${klass.name}” and its attendance records were deleted.`);
      res.redirect("/admin/attendance");
    })
  );

  router.get(
    "/classes/:id",
    asyncRoute(async (req, res, next) => {
      const klass = await loadClass(db, req.params.id);
      if (!klass) return next();
      const [students, sessions] = await Promise.all([
        classStudents(db, klass.id),
        classSessions(db, klass.id),
      ]);
      const now = new Date();
      const opens = new Date(Math.ceil(now.getTime() / 900_000) * 900_000);
      const closes = new Date(opens.getTime() + 2 * 3_600_000);
      res.render("admin/attendance/class.html", {
        title: klass.name,
        klass,
        students,
        sessions,
        now,
        sessionDefaults: {
          date: opens.toISOString().slice(0, 10),
          opens: opens.toISOString().slice(0, 16),
          closes: closes.toISOString().slice(0, 16),
        },
      });
    })
  );

  router.post(
    "/classes/:id/students/:studentId/delete",
    asyncRoute(async (req, res, next) => {
      const klass = await loadClass(db, req.params.id);
      if (!klass || !isUuid(req.params.studentId)) return next();
      const deleted = await db.one(
        "delete from students where id = $1 and class_id = $2 returning full_name",
        [req.params.studentId, klass.id]
      );
      if (!deleted) return next();
      req.flash("success", `${deleted.full_name} was removed from the class.`);
      res.redirect(`/admin/attendance/classes/${klass.id}`);
    })
  );

  router.post(
    "/classes/:id/sessions",
    asyncRoute(async (req, res, next) => {
      const klass = await loadClass(db, req.params.id);
      if (!klass) return next();
      const { errors, value } = parseSessionForm(req.body);
      if (errors.length) {
        req.flash("error", errors[0]);
        return res.redirect(`/admin/attendance/classes/${klass.id}`);
      }
      const created = await db.one(
        `insert into sessions
           (class_id, title, session_date, opens_at, closes_at, checkin_token)
         values ($1, $2, $3, $4, $5, $6)
         returning id`,
        [klass.id, value.title, value.date, value.opensAt, value.closesAt, generateToken()]
      );
      req.flash("success", "Session created. Share the check-in link with the class.");
      res.redirect(`/admin/attendance/sessions/${created.id}`);
    })
  );

  router.get(
    "/classes/:id/report",
    asyncRoute(async (req, res, next) => {
      const klass = await loadClass(db, req.params.id);
      if (!klass) return next();
      const rows = await db.many(
        `select s.id, s.full_name, s.student_code, s.phone, s.email,
                (select count(*) from sessions se where se.class_id = $1)::int as total_sessions,
                (select count(*) from attendance a
                   join sessions se on se.id = a.session_id
                  where a.student_id = s.id and se.class_id = $1
                    and a.status in ('Present', 'Late'))::int as attended
           from students s
          where s.class_id = $1
          order by lower(s.full_name)`,
        [klass.id]
      );
      const report = rows.map((row) => ({
        ...row,
        percentage: row.total_sessions ? (row.attended / row.total_sessions) * 100 : 0,
      }));
      res.render("admin/attendance/report.html", {
        title: `Report — ${klass.name}`,
        klass,
        report,
      });
    })
  );

  router.get(
    "/classes/:id/report.csv",
    asyncRoute(async (req, res, next) => {
      const klass = await loadClass(db, req.params.id);
      if (!klass) return next();
      const rows = await db.many(
        `select s.full_name, s.student_code, s.phone, s.email,
                (select count(*) from sessions se where se.class_id = $1)::int as total_sessions,
                (select count(*) from attendance a
                   join sessions se on se.id = a.session_id
                  where a.student_id = s.id and se.class_id = $1
                    and a.status in ('Present', 'Late'))::int as attended
           from students s
          where s.class_id = $1
          order by lower(s.full_name)`,
        [klass.id]
      );
      const filename = `attendance-${klass.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.csv`;
      sendCsv(
        res,
        filename,
        ["Student", "Student ID", "Phone", "Email", "Sessions", "Attended", "Attendance %"],
        rows.map((row) => [
          row.full_name,
          row.student_code,
          row.phone || "",
          row.email || "",
          row.total_sessions,
          row.attended,
          row.total_sessions ? Math.round((row.attended / row.total_sessions) * 100) : 0,
        ])
      );
    })
  );

  router.get(
    "/sessions/:id",
    asyncRoute(async (req, res, next) => {
      const session = await loadSession(db, req.params.id);
      if (!session) return next();
      const [roster, attempts, klass] = await Promise.all([
        db.many(
          `select s.id, s.full_name, s.student_code, s.phone, s.email,
                  a.id as attendance_id, a.status, a.method, a.checked_in_at,
                  a.distance_m, a.accuracy_m, a.note, a.recorded_by
             from students s
             left join attendance a
               on a.student_id = s.id and a.session_id = $1
            where s.class_id = $2
            order by lower(s.full_name)`,
          [session.id, session.class_id]
        ),
        db.many(
          `select aa.*, s.full_name, s.student_code, s.phone
             from attendance_attempts aa
             left join students s on s.id = aa.student_id
            where aa.session_id = $1
              and aa.result in ('OutOfRange', 'LowAccuracy', 'TooEarly', 'TooLate')
            order by aa.attempted_at desc
            limit 40`,
          [session.id]
        ),
        loadClass(db, session.class_id),
      ]);

      const checkinPath = `/checkin/${session.checkin_token}`;
      const checkinUrl = absoluteUrl(req, config, checkinPath);
      let qrDataUrl = null;
      try {
        qrDataUrl = await QRCode.toDataURL(checkinUrl, {
          margin: 1,
          width: 360,
          color: { dark: "#0b3d2e", light: "#ffffff" },
        });
      } catch (error) {
        console.error("[qr]", error);
      }

      res.render("admin/attendance/session.html", {
        title: `${session.title} — ${session.class_name}`,
        session,
        klass,
        roster,
        attempts,
        checkinPath,
        checkinUrl,
        qrDataUrl,
        state: sessionState(session),
        graceMinutes: config.checkinGraceMinutes,
        maxAccuracyM: config.checkinMaxAccuracyM,
        now: new Date(),
      });
    })
  );

  router.post(
    "/sessions/:id/delete",
    asyncRoute(async (req, res, next) => {
      const session = await loadSession(db, req.params.id);
      if (!session) return next();
      await db.query("delete from sessions where id = $1", [session.id]);
      req.flash("success", "Session deleted.");
      res.redirect(`/admin/attendance/classes/${session.class_id}`);
    })
  );

  router.post(
    "/sessions/:id/mark",
    asyncRoute(async (req, res, next) => {
      const session = await loadSession(db, req.params.id);
      if (!session) return next();
      const studentId = String(req.body.student_id ?? "");
      const status = String(req.body.status ?? "");
      const note = cleanText(req.body.note, 300);

      if (!isUuid(studentId) || !MANUAL_STATUSES.includes(status)) {
        req.flash("error", "Choose a student and a valid attendance status.");
        return res.redirect(`/admin/attendance/sessions/${session.id}`);
      }
      const student = await db.one(
        "select id from students where id = $1 and class_id = $2",
        [studentId, session.class_id]
      );
      if (!student) {
        req.flash("error", "That student is not in this class.");
        return res.redirect(`/admin/attendance/sessions/${session.id}`);
      }
      if (!note) {
        req.flash("error", "Add a short reason for a manual attendance entry.");
        return res.redirect(`/admin/attendance/sessions/${session.id}`);
      }

      await db.query(
        `insert into attendance
           (session_id, student_id, status, method, recorded_by, note)
         values ($1, $2, $3, 'Manual', $4, $5)
         on conflict (session_id, student_id) do update
           set status = excluded.status,
               method = 'Manual',
               checked_in_at = now(),
               recorded_by = excluded.recorded_by,
               note = excluded.note,
               latitude = null, longitude = null, accuracy_m = null, distance_m = null`,
        [session.id, student.id, status, req.session.admin.username, note]
      );
      req.flash("success", `Attendance marked as ${status}.`);
      res.redirect(`/admin/attendance/sessions/${session.id}`);
    })
  );

  router.post(
    "/sessions/:id/attempts/:attemptId/approve",
    asyncRoute(async (req, res, next) => {
      const session = await loadSession(db, req.params.id);
      if (!session) return next();
      const attempt = await db.one(
        `select * from attendance_attempts
          where id = $1 and session_id = $2 and result in
            ('OutOfRange', 'LowAccuracy', 'TooEarly', 'TooLate')`,
        [req.params.attemptId, session.id]
      );
      if (!attempt || !attempt.student_id) {
        req.flash("error", "That attempt can no longer be approved.");
        return res.redirect(`/admin/attendance/sessions/${session.id}`);
      }
      const note = cleanText(req.body.review_note, 300) || "Approved after review.";
      await db.query(
        `insert into attendance
           (session_id, student_id, status, method, recorded_by, note,
            latitude, longitude, accuracy_m, distance_m)
         values ($1, $2, 'Present', 'Manual', $3, $4, $5, $6, $7, $8)
         on conflict (session_id, student_id) do update
           set status = 'Present', method = 'Manual', recorded_by = excluded.recorded_by,
               note = excluded.note, checked_in_at = now()`,
        [
          session.id,
          attempt.student_id,
          req.session.admin.username,
          note,
          attempt.latitude,
          attempt.longitude,
          attempt.accuracy_m,
          attempt.distance_m,
        ]
      );
      await db.query(
        `update attendance_attempts
            set result = 'Approved', reviewed_by = $1, reviewed_at = now(), review_note = $2
          where id = $3`,
        [req.session.admin.username, note, attempt.id]
      );
      req.flash("success", "Check-in approved and marked present.");
      res.redirect(`/admin/attendance/sessions/${session.id}`);
    })
  );

  router.post(
    "/sessions/:id/attempts/:attemptId/reject",
    asyncRoute(async (req, res, next) => {
      const session = await loadSession(db, req.params.id);
      if (!session) return next();
      const note = cleanText(req.body.review_note, 300) || "Rejected after review.";
      const updated = await db.one(
        `update attendance_attempts
            set result = 'Rejected', reviewed_by = $1, reviewed_at = now(), review_note = $2
          where id = $3 and session_id = $4
            and result in ('OutOfRange', 'LowAccuracy', 'TooEarly', 'TooLate')
          returning id`,
        [req.session.admin.username, note, req.params.attemptId, session.id]
      );
      if (!updated) {
        req.flash("error", "That attempt can no longer be rejected.");
      } else {
        req.flash("success", "Attempt rejected.");
      }
      res.redirect(`/admin/attendance/sessions/${session.id}`);
    })
  );

  router.get(
    "/sessions/:id/export.csv",
    asyncRoute(async (req, res, next) => {
      const session = await loadSession(db, req.params.id);
      if (!session) return next();
      const rows = await db.many(
        `select s.full_name, s.student_code, s.phone, s.email,
                coalesce(a.status, 'Absent') as status,
                a.method, a.checked_in_at, a.distance_m, a.accuracy_m, a.note
           from students s
           left join attendance a
             on a.student_id = s.id and a.session_id = $1
          where s.class_id = $2
          order by lower(s.full_name)`,
        [session.id, session.class_id]
      );
      const filename = `attendance-${session.session_date}-${session.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")}.csv`;
      sendCsv(
        res,
        filename,
        ["Student", "Student ID", "Phone", "Email", "Status", "Method", "Checked in", "Distance (m)", "Accuracy (m)", "Note"],
        rows.map((row) => [
          row.full_name,
          row.student_code,
          row.phone || "",
          row.email || "",
          row.status,
          row.method || "",
          row.checked_in_at ? formatDateTime(row.checked_in_at) : "",
          row.distance_m === null ? "" : Math.round(row.distance_m),
          row.accuracy_m === null ? "" : Math.round(row.accuracy_m),
          row.note || "",
        ])
      );
    })
  );

  return router;
}

/** Public check-in router factory. */
export function publicRouter({ config, db }) {
  const router = express.Router();
  const limiter = new LoginLimiter({ maxAttempts: 20, windowSeconds: 300 });

  async function loadByToken(token) {
    if (!token || !/^[a-f0-9]{48}$/i.test(token)) return null;
    return db.one(
      `select se.id, se.class_id, se.title, se.session_date::text as session_date,
              se.opens_at, se.closes_at, se.checkin_token, se.created_at,
              c.name as class_name, c.venue_name, c.latitude, c.longitude,
              c.radius_m
         from sessions se
         join classes c on c.id = se.class_id
        where se.checkin_token = $1`,
      [token]
    );
  }

  router.get(
    "/:token",
    asyncRoute(async (req, res, next) => {
      const session = await loadByToken(req.params.token);
      if (!session) return next();
      res.render("checkin.html", {
        title: `Check in — ${session.class_name}`,
        session,
        state: sessionState(session),
        maxAccuracy: config.checkinMaxAccuracyM,
        venue: { lat: session.latitude, lng: session.longitude },
        radius: session.radius_m,
      });
    })
  );

  router.post(
    "/:token",
    asyncRoute(async (req, res, next) => {
      const key = `${req.ip || "unknown"}:${req.params.token}`;
      const retryAfter = limiter.retryAfter(key);
      if (retryAfter > 0) {
        res.setHeader("Retry-After", String(retryAfter));
        return res.status(429).json({
          ok: false,
          result: "RateLimited",
          error: "Too many attempts. Please wait a few minutes and try again.",
        });
      }

      const session = await loadByToken(req.params.token);
      if (!session) {
        return res.status(404).json({ ok: false, error: "This check-in link is not valid." });
      }

      const details = parseStudentDetails(req.body);
      if (details.error) {
        limiter.recordFailure(key);
        return res.status(400).json({
          ok: false,
          result: "InvalidDetails",
          error: details.error,
        });
      }
      const coordinates = parseCoordinates(req.body);
      if (!coordinates.value) {
        limiter.recordFailure(key);
        return res.status(400).json({
          ok: false,
          result: "InvalidLocation",
          error: coordinates.error,
        });
      }

      const { fullName, studentCode, phone, email } = details.value;
      let student = await db.one(
        "select id, full_name from students where class_id = $1 and student_code = $2",
        [session.class_id, studentCode]
      );
      if (!student) {
        try {
          student = await db.one(
            `insert into students (class_id, full_name, phone, email, student_code)
             values ($1, $2, $3, $4, $5)
             returning id, full_name`,
            [session.class_id, fullName, phone, email, studentCode]
          );
        } catch (error) {
          if (error.code !== "23505") throw error;
          student = await db.one(
            "select id, full_name from students where class_id = $1 and student_code = $2",
            [session.class_id, studentCode]
          );
        }
      }

      const now = new Date();
      const distance = haversineMeters(
        coordinates.value.latitude,
        coordinates.value.longitude,
        session.latitude,
        session.longitude
      );
      const existing = await db.one(
        "select id from attendance where session_id = $1 and student_id = $2",
        [session.id, student.id]
      );

      const outcome = classifyCheckin({
        now,
        opensAt: new Date(session.opens_at),
        closesAt: new Date(session.closes_at),
        distanceM: distance,
        accuracyM: coordinates.value.accuracy,
        radiusM: session.radius_m,
        alreadyCheckedIn: Boolean(existing),
        maxAccuracyM: config.checkinMaxAccuracyM,
        graceMinutes: config.checkinGraceMinutes,
      });

      // Log every attempt, accepted or not, for the audit trail.
      const attempt = await db.one(
        `insert into attendance_attempts
           (session_id, student_id, latitude, longitude, accuracy_m, distance_m,
            result, ip_address, user_agent)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         returning id`,
        [
          session.id,
          student.id,
          coordinates.value.latitude,
          coordinates.value.longitude,
          coordinates.value.accuracy,
          distance,
          outcome.result,
          req.ip || null,
          String(req.get("user-agent") ?? "").slice(0, 300) || null,
        ]
      );

      if (outcome.result !== "Accepted") {
        limiter.recordFailure(key);
        const statusCode = outcome.result === "Duplicate" ? 409 : 422;
        return res.status(statusCode).json({
          ok: false,
          result: outcome.result,
          error: outcome.message,
          distanceM: distance === null ? null : Math.round(distance),
          accuracyM: Math.round(coordinates.value.accuracy),
        });
      }

      const inserted = await db.one(
        `insert into attendance
           (session_id, student_id, status, method, latitude, longitude,
            accuracy_m, distance_m, device_info)
         values ($1, $2, $3, 'GPS', $4, $5, $6, $7, $8)
         on conflict (session_id, student_id) do nothing
         returning id, status, checked_in_at`,
        [
          session.id,
          student.id,
          outcome.status,
          coordinates.value.latitude,
          coordinates.value.longitude,
          coordinates.value.accuracy,
          distance,
          String(req.get("user-agent") ?? "").slice(0, 300) || null,
        ]
      );

      if (!inserted) {
        await db.query(
          "update attendance_attempts set result = 'Duplicate' where id = $1",
          [attempt.id]
        );
        return res.status(409).json({
          ok: false,
          result: "Duplicate",
          error: "You have already checked in for this session.",
          distanceM: Math.round(distance),
        });
      }

      await db.query(
        `update students
            set full_name = $1,
                phone = coalesce($2, phone),
                email = coalesce($3, email),
                consent_given_at = coalesce(consent_given_at, now())
          where id = $4`,
        [fullName, phone, email, student.id]
      );

      limiter.reset(key);
      res.json({
        ok: true,
        status: inserted.status,
        message: outcome.message,
        distanceM: Math.round(distance),
        accuracyM: Math.round(coordinates.value.accuracy),
        checkedInAt: inserted.checked_in_at,
        studentName: fullName,
      });
    })
  );

  return router;
}

export default adminRouter;
