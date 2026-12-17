-- ClassCheck — class attendance with GPS verification.
-- Apply with `npm run db:migrate` (the app also applies migrations on boot).
-- Timestamps are stored as timestamptz. All form times are interpreted as
-- Africa/Accra (GMT, no daylight saving).

create table if not exists admin_users (
  id uuid primary key default gen_random_uuid(),
  username text not null unique,
  password_hash text not null,
  created_at timestamptz not null default now()
);

create table if not exists classes (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  venue_name text not null,
  latitude double precision not null check (latitude between -90 and 90),
  longitude double precision not null check (longitude between -180 and 180),
  radius_m integer not null default 150 check (radius_m between 20 and 5000),
  starts_on date,
  ends_on date,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists students (
  id uuid primary key default gen_random_uuid(),
  class_id uuid not null references classes(id) on delete cascade,
  full_name text not null,
  phone text,
  email text,
  student_code text not null,
  consent_given_at timestamptz,
  created_at timestamptz not null default now(),
  unique (class_id, student_code)
);

create table if not exists sessions (
  id uuid primary key default gen_random_uuid(),
  class_id uuid not null references classes(id) on delete cascade,
  title text not null,
  session_date date not null,
  opens_at timestamptz not null,
  closes_at timestamptz not null,
  checkin_token text not null unique,
  created_at timestamptz not null default now(),
  check (closes_at > opens_at)
);

create table if not exists attendance (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references sessions(id) on delete cascade,
  student_id uuid not null references students(id) on delete cascade,
  status text not null check (status in ('Present', 'Late', 'Absent', 'Excused')),
  method text not null check (method in ('GPS', 'Manual')),
  checked_in_at timestamptz not null default now(),
  latitude double precision,
  longitude double precision,
  accuracy_m double precision,
  distance_m double precision,
  device_info text,
  recorded_by text,
  note text,
  unique (session_id, student_id)
);

create table if not exists attendance_attempts (
  id bigint generated always as identity primary key,
  session_id uuid not null references sessions(id) on delete cascade,
  student_id uuid references students(id) on delete set null,
  attempted_at timestamptz not null default now(),
  latitude double precision,
  longitude double precision,
  accuracy_m double precision,
  distance_m double precision,
  result text not null,
  ip_address text,
  user_agent text,
  reviewed_by text,
  reviewed_at timestamptz,
  review_note text
);

-- Row level security: the Express server connects as the database owner and is
-- the only writer. Enable RLS with no policies so the Supabase anon/authenticated
-- keys cannot read or write attendance data if they are ever exposed.
alter table admin_users enable row level security;
alter table classes enable row level security;
alter table students enable row level security;
alter table sessions enable row level security;
alter table attendance enable row level security;
alter table attendance_attempts enable row level security;

create index if not exists attendance_session_idx on attendance (session_id);
create index if not exists attendance_student_idx on attendance (student_id);
create index if not exists attendance_attempts_session_idx
  on attendance_attempts (session_id, attempted_at desc);
create index if not exists sessions_class_idx on sessions (class_id, opens_at desc);
create index if not exists students_class_idx on students (class_id);
