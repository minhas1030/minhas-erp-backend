-- Minhas Academy ERP — Database Schema (v2.1)
-- Run this once in your Supabase project's SQL Editor (Supabase → SQL Editor → New Query → paste → Run)
-- For a database that already exists (live since v2.0), run
-- migration-001-missing-columns.sql instead — it adds only what is missing
-- and is safe to run more than once.

create extension if not exists pgcrypto;

-- One row per school/academy that signs up
create table if not exists schools (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  tagline text default 'School & Academy Management',
  primary_color text default '#13233F',
  gold_color text default '#C0973B',
  logo_letter text default 'M',
  logo_image text default '', -- school logo (base64 image); used by PUT /api/school branding sync
  contact text default '',
  address text default '',
  created_at timestamptz default now()
);

-- Login accounts (Admin, Teacher, Parent, Accountant) — always belong to exactly one school
create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schools(id) on delete cascade,
  name text not null,
  -- Usernames are unique PER SCHOOL (not globally): two different schools may
  -- both have an "admin". Enforced by the unique(school_id, username) pair below.
  username text not null,
  password_hash text not null,
  role text not null default 'Admin',
  linked_student_id uuid, -- Parent accounts: which student this login belongs to
  assigned_class text, -- Teacher accounts: which class they teach
  email text, -- optional; used for contact / future password recovery
  phone text, -- optional; used for contact / WhatsApp
  created_at timestamptz default now(),
  unique (school_id, username)
);

-- Every other module (students, staff, fees, attendance, homework, notices,
-- events, complaints, admissions, library, transport, exams, expenses,
-- results, payruns, bookloans) is stored here as flexible JSON rows, scoped
-- to a school and a collection name. This keeps the schema simple and lets
-- new modules be added later without migrations, while still being a real,
-- permanent, ACID-safe database.
create table if not exists records (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schools(id) on delete cascade,
  collection text not null,
  data jsonb not null default '{}'::jsonb,
  created_at timestamptz default now(),
  deleted_at timestamptz -- soft delete (v2.1): DELETE sets this instead of removing the row; reads ignore deleted rows
);

-- Audit trail (v2.1): one row per create/update/delete through the API and
-- per admin user action (create-user, reset-password). Never written by the
-- frontend directly; the backend inserts it and never lets a failure here
-- break the request it records.
create table if not exists audit_logs (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schools(id) on delete cascade,
  user_id uuid, -- who did it (null only if the actor is unknown)
  action text not null, -- create | update | delete | create_user | reset_password
  collection text, -- e.g. students, fees, results, users
  record_id uuid, -- the records.id (or users.id) that was changed
  created_at timestamptz default now()
);

create index if not exists idx_records_school_collection on records(school_id, collection);
create index if not exists idx_records_deleted_at on records(deleted_at);
create index if not exists idx_users_username on users(username); -- login lookup; the per-school unique(school_id, username) pair above already indexes that pair
create index if not exists idx_audit_logs_school_created on audit_logs(school_id, created_at);
