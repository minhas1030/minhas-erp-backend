-- Minhas Academy ERP — Migration 001: missing columns + audit log + per-school usernames
-- ============================================================================
-- Run this in the Supabase SQL Editor (Supabase → SQL Editor → New Query →
-- paste → Run) against the LIVE database BEFORE deploying the v2.1 server.js.
-- Order matters: v2.1 queries reference deleted_at / audit_logs / the new
-- users columns, so deploy the new code only AFTER this migration succeeds.
--
-- Safe to run more than once: every statement uses IF NOT EXISTS / IF EXISTS.
-- ============================================================================

-- P0-1 (B1): columns server.js already reads/writes but schema.sql never had.
-- Without these, team-account creation (POST /auth/create-user) and branding
-- sync (PUT /api/school) fail with 500 in cloud mode.
alter table schools add column if not exists logo_image text default '';
alter table users add column if not exists linked_student_id uuid;
alter table users add column if not exists assigned_class text;

-- S7: contact fields for the password-reset flow (admin resets, then hands
-- the new password to the user out of band — there is no email service).
alter table users add column if not exists email text;
alter table users add column if not exists phone text;

-- S11: soft delete for the records table. DELETE in v2.1 sets deleted_at
-- instead of removing the row; reads filter deleted rows out.
alter table records add column if not exists deleted_at timestamptz;

-- S11: audit trail — one row per create/update/delete and per admin user
-- action (create-user, reset-password).
create table if not exists audit_logs (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schools(id) on delete cascade,
  user_id uuid,
  action text not null,
  collection text,
  record_id uuid,
  created_at timestamptz default now()
);

create index if not exists idx_records_school_collection on records(school_id, collection);
create index if not exists idx_records_deleted_at on records(deleted_at);
create index if not exists idx_audit_logs_school_created on audit_logs(school_id, created_at);

-- S6: usernames unique PER SCHOOL instead of globally.
-- Step 1: drop the old global unique constraint (created by
-- "username text unique" in the v2.0 schema). Harmless if it is already gone.
alter table users drop constraint if exists users_username_key;

-- Step 2 (SEPARATE, CLEARLY MARKED — READ BEFORE RUNNING):
-- Creates the per-school unique index. This step will FAIL if the live
-- database already has two different schools sharing a username (possible
-- only if usernames were inserted while the global constraint was missing).
-- If it fails: find the duplicates first with
--   select username, count(*) from users group by username having count(*) > 1;
-- rename the colliding usernames in Supabase (Table Editor → users) so each
-- school's username is unique within that school, then re-run ONLY this line.
create unique index if not exists idx_users_school_username on users(school_id, username);
