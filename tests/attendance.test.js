import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";
import request from "supertest";

import { createDb, runMigrations } from "../src/db.js";
import { createConfig } from "../src/config.js";
import { createApp, seedAdmin } from "../src/server.js";
import { classifyCheckin, haversineMeters } from "../src/geo.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, "..", "supabase", "migrations");

const VENUE = { lat: 5.6037, lng: -0.187 };
const FAR_AWAY = { lat: 5.7, lng: -0.187 };

let pglite;
let db;
let app;
let config;

beforeEach(async () => {
  pglite = new PGlite();
  await pglite.waitReady;
  db = createDb({ executor: pglite });
  await runMigrations(db, MIGRATIONS_DIR);
  config = createConfig(
    {
      SECRET_KEY: "test-secret-key-for-suite",
      ADMIN_USERNAME: "admin",
      ADMIN_PASSWORD: "secret123",
      CHECKIN_MAX_ACCURACY_M: "100",
      CHECKIN_GRACE_MINUTES: "15",
      PUBLIC_BASE_URL: "https://attendance.example.test",
    },
    { testing: true, trustProxy: false, sessionCookieSecure: false }
  );
  await seedAdmin(db, config, { quiet: true });
  app = createApp({ config, db });
});

afterEach(async () => {
  await db.close();
});

function extractHidden(html, name) {
  const match = new RegExp(`name="${name}" value="([^"]+)"`).exec(html);
  return match ? match[1] : null;
}

function extractMeta(html) {
  const match = /name="csrf-token" content="([^"]+)"/.exec(html);
  return match ? match[1] : null;
}

async function loginAgent() {
  const agent = request.agent(app);
  const page = await agent.get("/admin/login").expect(200);
  const csrf = extractHidden(page.text, "_csrf");
  await agent
    .post("/admin/login")
    .type("form")
    .send({ _csrf: csrf, username: "admin", password: "secret123" })
    .expect(302);
  return agent;
}

async function csrfFrom(agent, url) {
  const res = await agent.get(url).expect(200);
  return extractHidden(res.text, "_csrf");
}

function localInput(date) {
  return date.toISOString().slice(0, 16);
}

async function createClass(agent, overrides = {}) {
  const csrf = await csrfFrom(agent, "/admin/attendance");
  const res = await agent
    .post("/admin/attendance/classes")
    .type("form")
    .send({
      _csrf: csrf,
      name: "Tailoring Cohort A",
      venue_name: "Main Lecture Hall",
      latitude: String(VENUE.lat),
      longitude: String(VENUE.lng),
      radius_m: "150",
      starts_on: "",
      ends_on: "",
      active: "on",
      ...overrides,
    })
    .expect(302);
  return res.headers.location.split("/").pop();
}

const AMA = {
  full_name: "Ama Mensah",
  student_code: "AMA-1001",
  phone: "0200000000",
  email: "ama@example.com",
};

function studentBody(overrides = {}) {
  return {
    ...AMA,
    latitude: VENUE.lat,
    longitude: VENUE.lng,
    accuracy: 10,
    ...overrides,
  };
}

async function createSession(agent, classId, { opensAt, closesAt, title = "Session 1" } = {}) {
  const now = new Date();
  const opens = opensAt || new Date(now.getTime() - 5 * 60 * 1000);
  const closes = closesAt || new Date(now.getTime() + 60 * 60 * 1000);
  const csrf = await csrfFrom(agent, `/admin/attendance/classes/${classId}`);
  const res = await agent
    .post(`/admin/attendance/classes/${classId}/sessions`)
    .type("form")
    .send({
      _csrf: csrf,
      title,
      session_date: opens.toISOString().slice(0, 10),
      opens_at: localInput(opens),
      closes_at: localInput(closes),
    })
    .expect(302);
  const id = res.headers.location.split("/").pop();
  return db.one("select * from sessions where id = $1", [id]);
}

async function checkinAgent(token) {
  const agent = request.agent(app);
  const page = await agent.get(`/checkin/${token}`).expect(200);
  return { agent, csrf: extractMeta(page.text), page: page.text };
}

function postCheckin(agent, token, csrf, body) {
  return agent
    .post(`/checkin/${token}`)
    .set("X-CSRF-Token", csrf)
    .send(body);
}

/* ------------------------------------------------------------------ */
/* Pure geo rules                                                      */
/* ------------------------------------------------------------------ */

test("haversineMeters returns 0 for identical points and ~111 m for 0.001° latitude", () => {
  assert.equal(haversineMeters(VENUE.lat, VENUE.lng, VENUE.lat, VENUE.lng), 0);
  const distance = haversineMeters(VENUE.lat, VENUE.lng, VENUE.lat + 0.001, VENUE.lng);
  assert.ok(distance > 110 && distance < 112, `unexpected distance ${distance}`);
});

test("classifyCheckin applies rules in order", () => {
  const now = new Date("2026-01-10T09:05:00Z");
  const base = {
    now,
    opensAt: new Date("2026-01-10T09:00:00Z"),
    closesAt: new Date("2026-01-10T11:00:00Z"),
    distanceM: 20,
    accuracyM: 15,
    radiusM: 150,
  };

  assert.equal(classifyCheckin(base).status, "Present");
  assert.equal(
    classifyCheckin({ ...base, now: new Date("2026-01-10T09:16:00Z") }).status,
    "Late"
  );
  assert.equal(classifyCheckin({ ...base, alreadyCheckedIn: true }).result, "Duplicate");
  assert.equal(
    classifyCheckin({ ...base, now: new Date("2026-01-10T08:59:00Z") }).result,
    "TooEarly"
  );
  assert.equal(
    classifyCheckin({ ...base, now: new Date("2026-01-10T11:01:00Z") }).result,
    "TooLate"
  );
  assert.equal(classifyCheckin({ ...base, accuracyM: 101 }).result, "LowAccuracy");
  assert.equal(classifyCheckin({ ...base, distanceM: 151 }).result, "OutOfRange");
  assert.equal(classifyCheckin({ ...base, distanceM: 150, accuracyM: 100 }).result, "Accepted");
});

/* ------------------------------------------------------------------ */
/* Admin auth, CSRF and CRUD                                           */
/* ------------------------------------------------------------------ */

test("admin area requires login and rejects wrong credentials", async () => {
  await request(app).get("/admin/attendance").expect(302).expect("Location", "/admin/login");

  const agent = request.agent(app);
  const page = await agent.get("/admin/login").expect(200);
  const csrf = extractHidden(page.text, "_csrf");
  await agent
    .post("/admin/login")
    .type("form")
    .send({ _csrf: csrf, username: "admin", password: "wrong" })
    .expect(401);
});

test("POST without a CSRF token is rejected", async () => {
  const agent = await loginAgent();
  await agent
    .post("/admin/attendance/classes")
    .type("form")
    .send({ name: "No token", venue_name: "Hall", latitude: "5.6", longitude: "-0.2", radius_m: "150" })
    .expect(403);
});

test("admin can create a class and session; students register by checking in", async () => {
  const agent = await loginAgent();
  const classId = await createClass(agent);
  const session = await createSession(agent, classId);

  assert.equal(session.checkin_token.length, 48);

  const classPage = await agent.get(`/admin/attendance/classes/${classId}`).expect(200);
  assert.match(classPage.text, /Tailoring Cohort A/);
  assert.doesNotMatch(classPage.text, /Add a student/);
  assert.doesNotMatch(classPage.text, /\/students"/);

  // Teachers cannot add students through the admin area.
  const csrf = extractHidden(classPage.text, "_csrf");
  await agent
    .post(`/admin/attendance/classes/${classId}/students`)
    .type("form")
    .send({ _csrf: csrf, full_name: "Ama Mensah", student_code: "AMA-1001" })
    .expect(404);
  assert.equal(await db.one("select id from students where class_id = $1", [classId]), null);

  const sessionPage = await agent.get(`/admin/attendance/sessions/${session.id}`).expect(200);
  assert.match(sessionPage.text, new RegExp(`/checkin/${session.checkin_token}`));
  assert.match(sessionPage.text, /data:image\/png;base64,/);

  const { agent: studentAgent, csrf: studentCsrf, page } = await checkinAgent(session.checkin_token);
  assert.match(page, /name="full_name"/);
  assert.match(page, /name="student_code"/);
  assert.match(page, /name="phone"/);
  assert.match(page, /name="email"/);
  assert.doesNotMatch(page, /<select/);

  const res = await postCheckin(studentAgent, session.checkin_token, studentCsrf, studentBody()).expect(200);
  assert.equal(res.body.ok, true);

  const student = await db.one("select * from students where class_id = $1", [classId]);
  assert.equal(student.full_name, "Ama Mensah");
  assert.equal(student.student_code, "AMA-1001");
  assert.equal(student.phone, "0200000000");
  assert.equal(student.email, "ama@example.com");

  const updatedClass = await agent.get(`/admin/attendance/classes/${classId}`).expect(200);
  assert.match(updatedClass.text, /Ama Mensah/);
  assert.match(updatedClass.text, /0200000000/);
  assert.match(updatedClass.text, /ama@example\.com/);

  const dashboard = await agent.get("/admin/attendance").expect(200);
  assert.match(dashboard.text, /Tailoring Cohort A/);
});

test("admin validation errors are shown and invalid class ids return 404", async () => {
  const agent = await loginAgent();
  const csrf = await csrfFrom(agent, "/admin/attendance");
  const res = await agent
    .post("/admin/attendance/classes")
    .type("form")
    .send({ _csrf: csrf, name: "", venue_name: "Hall", latitude: "999", longitude: "x", radius_m: "5" })
    .expect(302);
  assert.equal(res.headers.location, "/admin/attendance");
  await agent.get("/admin/attendance/classes/not-a-uuid").expect(404);
});

/* ------------------------------------------------------------------ */
/* GPS check-in                                                        */
/* ------------------------------------------------------------------ */

test("student inside the radius and time window checks in as Present", async () => {
  const agent = await loginAgent();
  const classId = await createClass(agent);
  const session = await createSession(agent, classId);

  const { agent: studentAgent, csrf, page } = await checkinAgent(session.checkin_token);
  assert.match(page, /Check in with GPS/);
  assert.match(page, /Full name/);
  assert.match(page, /Student ID/);
  assert.doesNotMatch(page, /name="student_id"/);
  assert.doesNotMatch(page, /<option/);

  const res = await postCheckin(studentAgent, session.checkin_token, csrf, studentBody({
    latitude: VENUE.lat + 0.0005,
    longitude: VENUE.lng,
    accuracy: 12,
  })).expect(200);

  assert.equal(res.body.ok, true);
  assert.equal(res.body.status, "Present");
  assert.equal(res.body.studentName, "Ama Mensah");
  assert.ok(res.body.distanceM >= 50 && res.body.distanceM <= 60, `distance ${res.body.distanceM}`);

  const student = await db.one("select * from students where class_id = $1 and student_code = $2", [classId, "AMA-1001"]);
  assert.equal(student.full_name, "Ama Mensah");
  assert.equal(student.phone, "0200000000");
  assert.equal(student.email, "ama@example.com");

  const record = await db.one("select * from attendance where session_id = $1 and student_id = $2", [session.id, student.id]);
  assert.equal(record.status, "Present");
  assert.equal(record.method, "GPS");
  assert.equal(record.recorded_by, null);

  const refreshed = await db.one("select consent_given_at from students where id = $1", [student.id]);
  assert.ok(refreshed.consent_given_at, "consent timestamp should be set");

  const sessionsPage = await agent.get(`/admin/attendance/sessions/${session.id}`).expect(200);
  assert.match(sessionsPage.text, /Present/);
  assert.match(sessionsPage.text, /Ama Mensah/);
  assert.match(sessionsPage.text, /0200000000/);
  assert.match(sessionsPage.text, /ama@example\.com/);
});

test("check-in after the grace period is recorded as Late", async () => {
  const now = new Date();
  const agent = await loginAgent();
  const classId = await createClass(agent);
  const session = await createSession(agent, classId, {
    opensAt: new Date(now.getTime() - 30 * 60 * 1000),
    closesAt: new Date(now.getTime() + 30 * 60 * 1000),
  });

  const { agent: studentAgent, csrf } = await checkinAgent(session.checkin_token);
  const res = await postCheckin(studentAgent, session.checkin_token, csrf, studentBody()).expect(200);
  assert.equal(res.body.status, "Late");
});

test("out-of-range check-in is rejected, logged and can be approved by an admin", async () => {
  const agent = await loginAgent();
  const classId = await createClass(agent);
  const session = await createSession(agent, classId);

  const { agent: studentAgent, csrf } = await checkinAgent(session.checkin_token);
  const rejected = await postCheckin(studentAgent, session.checkin_token, csrf, studentBody({
    latitude: FAR_AWAY.lat,
    longitude: FAR_AWAY.lng,
    accuracy: 15,
  })).expect(422);

  assert.equal(rejected.body.ok, false);
  assert.equal(rejected.body.result, "OutOfRange");
  assert.equal(await db.one("select id from attendance where session_id = $1", [session.id]), null);

  const student = await db.one("select * from students where class_id = $1 and student_code = $2", [classId, "AMA-1001"]);
  assert.equal(student.full_name, "Ama Mensah");

  const attempt = await db.one("select * from attendance_attempts where session_id = $1", [session.id]);
  assert.equal(attempt.result, "OutOfRange");
  assert.equal(attempt.student_id, student.id);

  const sessionPage = await agent.get(`/admin/attendance/sessions/${session.id}`).expect(200);
  assert.match(sessionPage.text, /Needs review/);
  assert.match(sessionPage.text, /Ama Mensah/);

  const adminCsrf = extractHidden(sessionPage.text, "_csrf");
  await agent
    .post(`/admin/attendance/sessions/${session.id}/attempts/${attempt.id}/approve`)
    .type("form")
    .send({ _csrf: adminCsrf })
    .expect(302);

  const approved = await db.one("select * from attendance where session_id = $1 and student_id = $2", [session.id, student.id]);
  assert.equal(approved.status, "Present");
  assert.equal(approved.method, "Manual");
  assert.equal(approved.recorded_by, "admin");

  const reviewed = await db.one("select * from attendance_attempts where id = $1", [attempt.id]);
  assert.equal(reviewed.result, "Approved");
});

test("low accuracy, early, late, duplicate, invalid details and invalid-token check-ins are handled", async () => {
  const now = new Date();
  const agent = await loginAgent();
  const classId = await createClass(agent);
  const session = await createSession(agent, classId);
  const { agent: studentAgent, csrf } = await checkinAgent(session.checkin_token);

  const low = await postCheckin(studentAgent, session.checkin_token, csrf, studentBody({
    accuracy: 250,
  })).expect(422);
  assert.equal(low.body.result, "LowAccuracy");

  const ok = await postCheckin(studentAgent, session.checkin_token, csrf, studentBody()).expect(200);
  assert.equal(ok.body.ok, true);

  const duplicate = await postCheckin(studentAgent, session.checkin_token, csrf, studentBody()).expect(409);
  assert.equal(duplicate.body.result, "Duplicate");

  // Early session
  const earlySession = await createSession(agent, classId, {
    title: "Early",
    opensAt: new Date(now.getTime() + 60 * 60 * 1000),
    closesAt: new Date(now.getTime() + 120 * 60 * 1000),
  });
  const early = await checkinAgent(earlySession.checkin_token);
  const earlyRes = await postCheckin(early.agent, earlySession.checkin_token, early.csrf, studentBody()).expect(422);
  assert.equal(earlyRes.body.result, "TooEarly");

  // Closed session
  const closedSession = await createSession(agent, classId, {
    title: "Closed",
    opensAt: new Date(now.getTime() - 120 * 60 * 1000),
    closesAt: new Date(now.getTime() - 60 * 60 * 1000),
  });
  const closed = await checkinAgent(closedSession.checkin_token);
  const closedRes = await postCheckin(closed.agent, closedSession.checkin_token, closed.csrf, studentBody()).expect(422);
  assert.equal(closedRes.body.result, "TooLate");

  // Invalid token
  await request(app).get(`/checkin/${"a".repeat(48)}`).expect(404);

  // Student details are required before a location attempt is considered.
  const missingName = await postCheckin(studentAgent, session.checkin_token, csrf, studentBody({
    full_name: "",
  })).expect(400);
  assert.equal(missingName.body.result, "InvalidDetails");

  const missingCode = await postCheckin(studentAgent, session.checkin_token, csrf, studentBody({
    student_code: "",
  })).expect(400);
  assert.equal(missingCode.body.result, "InvalidDetails");

  const badEmail = await postCheckin(studentAgent, session.checkin_token, csrf, studentBody({
    student_code: "NEW-1000",
    email: "not-an-email",
  })).expect(400);
  assert.equal(badEmail.body.result, "InvalidDetails");
});

/* ------------------------------------------------------------------ */
/* Manual attendance, reports and CSV exports                          */
/* ------------------------------------------------------------------ */

test("manual attendance requires a reason and is recorded as Manual", async () => {
  const agent = await loginAgent();
  const classId = await createClass(agent);
  const session = await createSession(agent, classId);

  // Student registers with a check-in attempt from outside the venue, so they
  // exist in the class without an attendance record yet.
  const { agent: studentAgent, csrf: studentCsrf } = await checkinAgent(session.checkin_token);
  await postCheckin(studentAgent, session.checkin_token, studentCsrf, studentBody({
    latitude: FAR_AWAY.lat,
  })).expect(422);
  const student = await db.one("select * from students where class_id = $1 and student_code = $2", [classId, "AMA-1001"]);

  const csrf = await csrfFrom(agent, `/admin/attendance/sessions/${session.id}`);

  await agent
    .post(`/admin/attendance/sessions/${session.id}/mark`)
    .type("form")
    .send({ _csrf: csrf, student_id: student.id, status: "Present", note: "" })
    .expect(302);
  assert.equal(await db.one("select id from attendance where session_id = $1", [session.id]), null);

  await agent
    .post(`/admin/attendance/sessions/${session.id}/mark`)
    .type("form")
    .send({ _csrf: csrf, student_id: student.id, status: "Excused", note: "Medical appointment" })
    .expect(302);

  const record = await db.one("select * from attendance where session_id = $1 and student_id = $2", [session.id, student.id]);
  assert.equal(record.status, "Excused");
  assert.equal(record.method, "Manual");
  assert.equal(record.note, "Medical appointment");
  assert.equal(record.recorded_by, "admin");
});

test("report percentages and CSV exports reflect attendance", async () => {
  const agent = await loginAgent();
  const classId = await createClass(agent);
  const session = await createSession(agent, classId, { title: "Week 1" });

  // Ama checks in with GPS.
  const amaAgent = await checkinAgent(session.checkin_token);
  await postCheckin(amaAgent.agent, session.checkin_token, amaAgent.csrf, studentBody()).expect(200);
  const ama = await db.one("select * from students where class_id = $1 and student_code = $2", [classId, "AMA-1001"]);

  // Kofi registers with an out-of-range attempt, then the admin marks him absent.
  const kofiAgent = await checkinAgent(session.checkin_token);
  const kofiBody = studentBody({
    full_name: "Kofi Boateng",
    student_code: "KOF-2002",
    email: "kofi@example.com",
    latitude: FAR_AWAY.lat,
  });
  await postCheckin(kofiAgent.agent, session.checkin_token, kofiAgent.csrf, kofiBody).expect(422);
  const kofi = await db.one("select * from students where class_id = $1 and student_code = $2", [classId, "KOF-2002"]);

  const csrf = await csrfFrom(agent, `/admin/attendance/sessions/${session.id}`);
  await agent
    .post(`/admin/attendance/sessions/${session.id}/mark`)
    .type("form")
    .send({ _csrf: csrf, student_id: kofi.id, status: "Absent", note: "No show" })
    .expect(302);

  const report = await agent.get(`/admin/attendance/classes/${classId}/report`).expect(200);
  assert.match(report.text, /100%/);
  assert.match(report.text, /0%/);
  assert.match(report.text, /data-progress="100"/);
  assert.match(report.text, /ama@example\.com/);
  assert.match(report.text, /kofi@example\.com/);

  const reportCsv = await agent
    .get(`/admin/attendance/classes/${classId}/report.csv`)
    .expect(200)
    .expect("Content-Type", /text\/csv/);
  assert.match(reportCsv.text, /"Ama Mensah","AMA-1001","0200000000","ama@example.com","1","1","100"/);
  assert.match(reportCsv.text, /"Kofi Boateng","KOF-2002","0200000000","kofi@example.com","1","0","0"/);

  const sessionCsv = await agent
    .get(`/admin/attendance/sessions/${session.id}/export.csv`)
    .expect(200)
    .expect("Content-Type", /text\/csv/);
  assert.match(sessionCsv.text, /"Ama Mensah","AMA-1001","0200000000","ama@example.com","Present","GPS"/);
  assert.match(sessionCsv.text, /"Kofi Boateng","KOF-2002","0200000000","kofi@example.com","Absent","Manual"/);
  assert.ok(ama.id && ama.id !== kofi.id);
});

test("check-in link is built from the configured public base URL", async () => {
  config.publicBaseUrl = "https://attendance.example.test";
  const agent = await loginAgent();
  const classId = await createClass(agent);
  const session = await createSession(agent, classId);
  const page = await agent.get(`/admin/attendance/sessions/${session.id}`).expect(200);
  assert.match(page.text, new RegExp(`https://attendance\\.example\\.test/checkin/${session.checkin_token}`));
});
