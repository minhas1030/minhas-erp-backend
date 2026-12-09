/**
 * Minhas Academy ERP — Backend API (PostgreSQL / Supabase edition)
 *
 * Real multi-tenant auth + a REAL, PERMANENT database (Postgres via Supabase's
 * free tier). Unlike a local JSON file, this data survives redeploys, server
 * restarts, and scales to many schools safely.
 *
 * Every school that signs up gets its own isolated data (scoped by school_id).
 * Passwords are hashed with bcrypt. Sessions use JWT tokens (7-day expiry).
 *
 * v2.1 security fixes (2026-12-08):
 *  - CORS restricted by ALLOWED_ORIGINS allowlist (open only with a loud
 *    startup warning when the env var is unset).
 *  - Hand-rolled in-memory rate limiter on login/signup (5 failed attempts
 *    per 15 minutes per IP+username, then 429).
 *  - JWT_SECRET has NO usable fallback: the server refuses to start without it.
 *  - JWT expiry shortened from 30 days to 7 days.
 *  - Usernames are unique per school, not globally.
 *  - Minimum 8-character passwords enforced server-side everywhere.
 *  - CRUD factory strips client-controlled internal fields (ownerId, school_id,
 *    id, created_at, deleted_at) and soft-deletes instead of hard-deleting.
 *  - Every create/update/delete is written to an audit_logs table.
 *  - Error responses never leak Postgres/database error text.
 *
 * Fix-up (2026-12-08):
 *  - results/bookloans/certificates now filter Parents to their linked child; payruns
 *    return 403 for Parents; new /api/settings collection (Admin write,
 *    Admin/Teacher/Accountant read) syncs school-wide settings across devices.
 *  - crud() gained readRoles (GET allowlist) and uniqueFields (POST 409 on
 *    duplicate fees studentId+month / payruns staffId+month).
 *
 * v2.2 (2026-12-08): public online admission form — GET /api/public/school/:id
 *  and POST /api/public/apply (no auth, honeypot + per-IP rate limits).
 *  Trash & Activity: GET ?deleted=true on every crud list (Admin only),
 *  POST /api/:collection/:id/restore (write roles) and /purge (Admin only),
 *  GET /api/audit-logs (Admin only).
 *  No new dependencies.
 *
 * v2.4 (2026-12-09): Staff Leave — new /api/leaves collection (same JSONB
 *  records pattern, no schema change). Admin-only writes: no user↔staff
 *  link exists (users has only linked_student_id + assigned_class), so a
 *  non-Admin's "own" record cannot be verified — Teacher/Accountant write
 *  is deliberately NOT opened. Parents get 403; Teacher/Accountant reads
 *  are filtered to their linked staff record (linkedStaffId — absent
 *  today, so they read nothing and cannot see another member's leave).
 *  Approve/reject is an Admin-only status change in the frontend; leave
 *  never touches payruns or staff attendance.
 */
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

// SECURITY: there is deliberately NO fallback secret here. The JWT secret is
// public knowledge if it lives in this file, and anyone who knows it can forge
// Admin tokens for ANY school. Set JWT_SECRET on Render (long random value)
// before deploying — the server will not start without it.
if(!process.env.JWT_SECRET){
  console.error('\n❌ Missing JWT_SECRET environment variable.');
  console.error('   Set it to a long random string on Render (Environment Variables).');
  console.error('   The server will NOT start without it — a fallback secret would let');
  console.error('   anyone forge Admin tokens for any school. See README.md.\n');
  process.exit(1);
}
const JWT_SECRET = process.env.JWT_SECRET;
const PORT = process.env.PORT || 4000;
const MIN_PASSWORD_LENGTH = 8;
const JWT_EXPIRY = '7d'; // was 30d — shorter window limits damage if a token leaks (S5)

if(!process.env.DATABASE_URL){
  console.error('\n❌ Missing DATABASE_URL environment variable.');
  console.error('   Set it to your Supabase Postgres connection string before starting the server.');
  console.error('   See README.md for step-by-step instructions.\n');
  process.exit(1);
}

if(!process.env.OWNER_SIGNUP_KEY){
  console.warn('\n⚠️  WARNING: OWNER_SIGNUP_KEY is not set — ANYONE on the internet can');
  console.warn('   self-register a new school via POST /api/auth/signup. Set a long random');
  console.warn('   OWNER_SIGNUP_KEY on Render before this backend is used by real schools.\n');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false } // required by Supabase's pooled connection
});

const app = express();

/* ---------------- CORS (S1) ---------------- */
// ALLOWED_ORIGINS: comma-separated list of frontend origins, e.g.
//   https://minhas-academy-erp.vercel.app,https://app.example.com
// If unset, CORS stays OPEN (any origin) so the pilot frontend — whose URL is
// not known yet — is not broken, but a loud warning is printed at startup.
// Set ALLOWED_ORIGINS on Render as soon as the frontend URL is known.
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
if(allowedOrigins.length){
  console.log(`CORS allowlist active for ${allowedOrigins.length} origin(s): ${allowedOrigins.join(', ')}`);
  app.use(cors({
    origin: (origin, cb) => {
      // No Origin header = same-origin / curl / mobile app: allow.
      if(!origin) return cb(null, true);
      if(allowedOrigins.includes(origin)) return cb(null, true);
      return cb(null, false);
    }
  }));
}else{
  console.warn('\n⚠️  WARNING: ALLOWED_ORIGINS is not set — CORS is OPEN to every origin.');
  console.warn('   Set ALLOWED_ORIGINS on Render (comma-separated frontend URLs) as soon');
  console.warn('   as the frontend is hosted. Until then any website can call this API.\n');
  app.use(cors());
}

app.use(express.json({ limit: '15mb' })); // raised from Express's 100kb default so photo uploads (base64) don't get rejected

/* ---------------- rate limiting (S2, hand-rolled, no new dependency) ---------------- */
// Max 5 FAILED attempts per 15 minutes per IP+username on login/signup,
// then 429. A successful login clears the counter. In-memory only: counters
// reset on server restart (acceptable on Render's single-instance free tier).
// NOTE: req.ip alone is the Render proxy's IP, so the client IP is read from
// X-Forwarded-For when present (Render sets it). The per-username part of the
// key keeps one attacker from locking out every user.
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX_FAILED = 5;
const failedAttempts = new Map(); // key "ip|username" -> { count, firstAt }

function rateLimitKey(req){
  const forwarded = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = forwarded || req.ip || 'unknown';
  const username = (req.body && typeof req.body.username === 'string') ? req.body.username.toLowerCase() : '';
  return ip + '|' + username;
}
function isRateLimited(req){
  const entry = failedAttempts.get(rateLimitKey(req));
  if(!entry) return false;
  if(Date.now() - entry.firstAt > RATE_LIMIT_WINDOW_MS){
    failedAttempts.delete(rateLimitKey(req));
    return false;
  }
  return entry.count >= RATE_LIMIT_MAX_FAILED;
}
function recordFailedAttempt(req){
  const key = rateLimitKey(req);
  const now = Date.now();
  const entry = failedAttempts.get(key);
  if(!entry || now - entry.firstAt > RATE_LIMIT_WINDOW_MS){
    failedAttempts.set(key, { count: 1, firstAt: now });
  }else{
    entry.count += 1;
  }
}
function clearFailedAttempts(req){
  failedAttempts.delete(rateLimitKey(req));
}
// Periodic cleanup so the map cannot grow forever.
setInterval(() => {
  const now = Date.now();
  for(const [key, entry] of failedAttempts){
    if(now - entry.firstAt > RATE_LIMIT_WINDOW_MS) failedAttempts.delete(key);
  }
}, RATE_LIMIT_WINDOW_MS).unref();

/* ---------------- helpers ---------------- */
function sign(user){
  return jwt.sign({ id: user.id, schoolId: user.schoolId, role: user.role, name: user.name, linkedStudentId: user.linkedStudentId || null, assignedClass: user.assignedClass || null, email: user.email || null, phone: user.phone || null }, JWT_SECRET, { expiresIn: JWT_EXPIRY });
}
function auth(req, res, next){
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if(!token) return res.status(401).json({ error: 'Missing token' });
  try{
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  }catch(e){
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}
function requireRole(...roles){
  return (req, res, next) => {
    if(!roles.includes(req.user.role)) return res.status(403).json({ error: 'Not authorized for this action' });
    next();
  };
}
function mapSchool(row){
  if(!row) return null;
  return {
    id: row.id, name: row.name, tagline: row.tagline,
    primaryColor: row.primary_color, goldColor: row.gold_color, logoLetter: row.logo_letter, logoImage: row.logo_image,
    contact: row.contact, address: row.address
  };
}
function mapUser(row){
  if(!row) return null;
  return {
    id: row.id, name: row.name, role: row.role, schoolId: row.school_id,
    linkedStudentId: row.linked_student_id || null, assignedClass: row.assigned_class || null,
    email: row.email || null, phone: row.phone || null
  };
}
// S7: one password rule, enforced server-side on every password-setting route.
function validPassword(password){
  return typeof password === 'string' && password.length >= MIN_PASSWORD_LENGTH;
}
function passwordError(res){
  return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters long` });
}

// S11: best-effort audit log. It must NEVER break the request it records:
// if the audit_logs table is missing (migration not run yet) or the insert
// fails for any reason, log server-side and continue.
async function auditLog(schoolId, userId, action, collection, recordId){
  try{
    await pool.query(
      'INSERT INTO audit_logs (school_id, user_id, action, collection, record_id) VALUES ($1,$2,$3,$4,$5)',
      [schoolId, userId || null, action, collection || null, recordId || null]
    );
  }catch(e){
    console.error('audit_log failed (non-fatal):', e.message);
  }
}

// S9: fields a client must never control. Stripped from every CRUD insert and
// update before the data touches the database, so a caller cannot overwrite
// ownership (ownerId), reassign a record to another school (school_id),
// impersonate a row id (id), or fake timestamps / un-delete records.
const PROTECTED_FIELDS = ['ownerId', 'school_id', 'id', 'created_at', 'deleted_at'];
function stripProtectedFields(body){
  const data = { ...(body || {}) };
  for(const field of PROTECTED_FIELDS) delete data[field];
  return data;
}

/* ================= AUTH ================= */

// Register a brand-new school + its first Admin account
app.post('/api/auth/signup', async (req, res) => {
  if(isRateLimited(req)) return res.status(429).json({ error: 'Too many failed attempts. Please try again later.' });
  const { schoolName, adminName, username, password, ownerKey, email, phone } = req.body || {};
  // Owner-only gate: if OWNER_SIGNUP_KEY is set in the environment, every signup
  // must include the matching key. This means only YOU (who knows the key) can
  // create new school accounts — no one else can self-register, even if they
  // have this file and your backend URL.
  if(process.env.OWNER_SIGNUP_KEY){
    if(!ownerKey || ownerKey !== process.env.OWNER_SIGNUP_KEY){
      recordFailedAttempt(req);
      return res.status(403).json({ error: 'Invalid or missing owner key — only the software owner can create new school accounts.' });
    }
  }
  if(!schoolName || !adminName || !username || !password){
    recordFailedAttempt(req);
    return res.status(400).json({ error: 'schoolName, adminName, username and password are all required' });
  }
  if(!validPassword(password)){
    recordFailedAttempt(req);
    return passwordError(res);
  }
  const client = await pool.connect();
  try{
    await client.query('BEGIN');
    // NOTE (S6): usernames are unique PER SCHOOL, not globally. This signup
    // creates a brand-new school, so no username can collide here — there is
    // deliberately no global duplicate check anymore. Two different schools
    // may both have an "admin" user; login tries each matching row's password.
    const schoolResult = await client.query(
      `INSERT INTO schools (name, tagline, logo_letter) VALUES ($1,$2,$3) RETURNING *`,
      [schoolName, 'School & Academy Management', schoolName.charAt(0).toUpperCase()]
    );
    const school = schoolResult.rows[0];
    const passwordHash = bcrypt.hashSync(password, 10);
    const userResult = await client.query(
      `INSERT INTO users (school_id, name, username, password_hash, role, email, phone) VALUES ($1,$2,$3,$4,'Admin',$5,$6) RETURNING *`,
      [school.id, adminName, username, passwordHash, email || null, phone || null]
    );
    await client.query('COMMIT');
    const user = userResult.rows[0];
    clearFailedAttempts(req);
    const token = sign({ id: user.id, schoolId: school.id, role: 'Admin', name: adminName, email: user.email, phone: user.phone });
    auditLog(school.id, user.id, 'create_user', 'users', user.id);
    res.json({ token, user: { id: user.id, name: adminName, role: 'Admin', schoolId: school.id, email: user.email || null, phone: user.phone || null }, school: mapSchool(school) });
  }catch(e){
    await client.query('ROLLBACK');
    console.error('signup failed:', e);
    recordFailedAttempt(req);
    res.status(500).json({ error: 'Signup failed. Please try again.' });
  }finally{
    client.release();
  }
});

// Admin creates additional staff/parent/teacher logins for their own school
app.post('/api/auth/create-user', auth, requireRole('Admin'), async (req, res) => {
  const { name, username, password, role, linkedStudentId, assignedClass, email, phone } = req.body || {};
  if(!name || !username || !password || !role) return res.status(400).json({ error: 'name, username, password, role required' });
  if(!validPassword(password)) return passwordError(res);
  try{
    // S6: duplicate check scoped to THIS school only — another school may
    // already use the same username; that is fine.
    const existing = await pool.query('SELECT id FROM users WHERE school_id=$1 AND username=$2', [req.user.schoolId, username]);
    if(existing.rows.length) return res.status(409).json({ error: 'Username already taken' });
    const result = await pool.query(
      `INSERT INTO users (school_id, name, username, password_hash, role, linked_student_id, assigned_class, email, phone) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, name, role, email, phone`,
      [req.user.schoolId, name, username, bcrypt.hashSync(password, 10), role, linkedStudentId || null, assignedClass || null, email || null, phone || null]
    );
    auditLog(req.user.schoolId, req.user.id, 'create_user', 'users', result.rows[0].id);
    res.json(result.rows[0]);
  }catch(e){
    console.error('create-user failed:', e);
    res.status(500).json({ error: 'Could not create user. Please try again.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  if(isRateLimited(req)) return res.status(429).json({ error: 'Too many failed attempts. Please try again later.' });
  const { username, password } = req.body || {};
  try{
    // S6: usernames are unique per school, so several schools may share one
    // username. Try each matching row's password hash until one matches —
    // the first match wins. (Two schools sharing both username AND password
    // is an accepted edge case: the earliest-created account wins.)
    const result = await pool.query('SELECT * FROM users WHERE username=$1 ORDER BY created_at ASC', [username]);
    let user = null;
    for(const row of result.rows){
      if(bcrypt.compareSync(password || '', row.password_hash)){ user = row; break; }
    }
    if(!user){
      recordFailedAttempt(req);
      return res.status(401).json({ error: 'Invalid username or password' });
    }
    clearFailedAttempts(req);
    const schoolResult = await pool.query('SELECT * FROM schools WHERE id=$1', [user.school_id]);
    const token = sign({ id: user.id, schoolId: user.school_id, role: user.role, name: user.name, linkedStudentId: user.linked_student_id, assignedClass: user.assigned_class, email: user.email, phone: user.phone });
    res.json({
      token,
      user: mapUser(user),
      school: mapSchool(schoolResult.rows[0])
    });
  }catch(e){
    console.error('login failed:', e);
    res.status(500).json({ error: 'Login failed. Please try again.' });
  }
});

// Change your own password (fixes the dead Change Password fields in Settings).
// Wrong current password -> 401 with a generic message (no hint about which
// part was wrong, and no account enumeration).
app.post('/api/auth/change-password', auth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if(!currentPassword || !newPassword) return res.status(400).json({ error: 'currentPassword and newPassword are both required' });
  if(!validPassword(newPassword)) return passwordError(res);
  try{
    const result = await pool.query('SELECT password_hash FROM users WHERE id=$1 AND school_id=$2', [req.user.id, req.user.schoolId]);
    const user = result.rows[0];
    if(!user || !bcrypt.compareSync(currentPassword, user.password_hash)){
      return res.status(401).json({ error: 'Current password is incorrect' });
    }
    await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2 AND school_id=$3', [bcrypt.hashSync(newPassword, 10), req.user.id, req.user.schoolId]);
    res.json({ ok: true });
  }catch(e){
    console.error('change-password failed:', e);
    res.status(500).json({ error: 'Could not change password. Please try again.' });
  }
});

// Admin-initiated password reset — the lockout rescue. There is no email
// service, so an Admin resets a locked-out user's password and hands them the
// new one out of band (in person / WhatsApp). The user must belong to the
// admin's own school; otherwise 404 (same as "not found" — no cross-school
// information is leaked).
app.post('/api/auth/reset-password', auth, requireRole('Admin'), async (req, res) => {
  const { userId, newPassword } = req.body || {};
  if(!userId || !newPassword) return res.status(400).json({ error: 'userId and newPassword are both required' });
  if(!validPassword(newPassword)) return passwordError(res);
  try{
    const result = await pool.query(
      'UPDATE users SET password_hash=$1 WHERE id=$2 AND school_id=$3 RETURNING id',
      [bcrypt.hashSync(newPassword, 10), userId, req.user.schoolId]
    );
    if(!result.rows.length) return res.status(404).json({ error: 'User not found' });
    auditLog(req.user.schoolId, req.user.id, 'reset_password', 'users', userId);
    res.json({ ok: true });
  }catch(e){
    console.error('reset-password failed:', e);
    res.status(500).json({ error: 'Could not reset password. Please try again.' });
  }
});

app.get('/api/auth/me', auth, async (req, res) => {
  try{
    const schoolResult = await pool.query('SELECT * FROM schools WHERE id=$1', [req.user.schoolId]);
    res.json({ user: req.user, school: mapSchool(schoolResult.rows[0]) });
  }catch(e){
    console.error('me failed:', e);
    res.status(500).json({ error: 'Could not load profile. Please try again.' });
  }
});

/* ================= SCHOOL / BRANDING ================= */
app.get('/api/school', auth, async (req, res) => {
  try{
    const result = await pool.query('SELECT * FROM schools WHERE id=$1', [req.user.schoolId]);
    res.json(mapSchool(result.rows[0]));
  }catch(e){ console.error('get school failed:', e); res.status(500).json({ error: 'Could not load school. Please try again.' }); }
});

app.put('/api/school', auth, requireRole('Admin'), async (req, res) => {
  const { name, tagline, primaryColor, goldColor, logoLetter, logoImage, contact, address } = req.body || {};
  try{
    const result = await pool.query(
      `UPDATE schools SET
        name = COALESCE($1, name), tagline = COALESCE($2, tagline),
        primary_color = COALESCE($3, primary_color), gold_color = COALESCE($4, gold_color),
        logo_letter = COALESCE($5, logo_letter), logo_image = COALESCE($6, logo_image),
        contact = COALESCE($7, contact), address = COALESCE($8, address)
       WHERE id=$9 RETURNING *`,
      [name, tagline, primaryColor, goldColor, logoLetter, logoImage, contact, address, req.user.schoolId]
    );
    res.json(mapSchool(result.rows[0]));
  }catch(e){ console.error('update school failed:', e); res.status(500).json({ error: 'Could not update school. Please try again.' }); }
});

/* ================= PUBLIC ADMISSION FORM (v2.2 — no login required) ================= */
// Public endpoints for the standalone admission form (?apply=<schoolId>).
// They must never leak contact/email or any settings beyond the class list,
// and must never leak Postgres error text.
// Rate limits (hand-rolled, same in-memory pattern as the login limiter):
//  - GET /api/public/school/:id — max 60 lookups per minute per IP.
//  - POST /api/public/apply — max 5 applications per 15 minutes per IP+schoolId.
const PUBLIC_SCHOOL_RATE_WINDOW_MS = 60 * 1000;
const PUBLIC_SCHOOL_RATE_MAX = 60;
const publicSchoolHits = new Map(); // ip -> { count, firstAt }
const PUBLIC_APPLY_RATE_WINDOW_MS = 15 * 60 * 1000;
const PUBLIC_APPLY_RATE_MAX = 5;
const publicApplyHits = new Map(); // "ip|schoolId" -> { count, firstAt }
const DEFAULT_CLASSES = ['Nursery','1','2','3','4','5','6','7','8','9','10'];

function clientIp(req){
  const forwarded = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.ip || 'unknown';
}
// Returns true when the key has exceeded its limit (and records the hit).
function publicRateLimited(map, key, windowMs, max){
  const now = Date.now();
  const entry = map.get(key);
  if(!entry || now - entry.firstAt > windowMs){
    map.set(key, { count: 1, firstAt: now });
    return false;
  }
  entry.count += 1;
  return entry.count > max;
}
// Periodic cleanup so the maps cannot grow forever.
setInterval(() => {
  const now = Date.now();
  for(const [key, entry] of publicSchoolHits){
    if(now - entry.firstAt > PUBLIC_SCHOOL_RATE_WINDOW_MS) publicSchoolHits.delete(key);
  }
  for(const [key, entry] of publicApplyHits){
    if(now - entry.firstAt > PUBLIC_APPLY_RATE_WINDOW_MS) publicApplyHits.delete(key);
  }
}, 60 * 1000).unref();

function isUuid(value){
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

// Public school profile for the admission form: branding + class list only.
// Never returns contact, email, address, logoImage, or any other setting.
app.get('/api/public/school/:id', async (req, res) => {
  if(publicRateLimited(publicSchoolHits, clientIp(req), PUBLIC_SCHOOL_RATE_WINDOW_MS, PUBLIC_SCHOOL_RATE_MAX)){
    return res.status(429).json({ error: 'Too many requests. Please try again later.' });
  }
  if(!isUuid(req.params.id)) return res.status(404).json({ error: 'School not found' });
  try{
    const schoolResult = await pool.query('SELECT * FROM schools WHERE id=$1', [req.params.id]);
    const school = schoolResult.rows[0];
    if(!school) return res.status(404).json({ error: 'School not found' });
    // Classes come from the school's settings record (the same list the admin
    // manages in Settings); fall back to the default list when unset/empty.
    let classes = DEFAULT_CLASSES;
    try{
      const settingsResult = await pool.query(
        "SELECT data FROM records WHERE school_id=$1 AND collection='settings' AND deleted_at IS NULL ORDER BY created_at ASC LIMIT 1",
        [school.id]
      );
      const rec = settingsResult.rows[0];
      if(rec && Array.isArray(rec.data.classes)){
        const cleaned = rec.data.classes.filter(c => typeof c === 'string' && c.trim()).map(c => c.trim());
        if(cleaned.length) classes = cleaned;
      }
    }catch(e){
      console.error('public school settings lookup failed (non-fatal):', e.message);
    }
    res.json({
      id: school.id, name: school.name, tagline: school.tagline,
      logoLetter: school.logo_letter, primaryColor: school.primary_color,
      goldColor: school.gold_color, classes
    });
  }catch(e){
    console.error('public school lookup failed:', e);
    res.status(500).json({ error: 'Could not load school. Please try again.' });
  }
});

// Public admission application. Honeypot field "website" must stay empty:
// a filled honeypot gets a fake {ok:true} with NO insert, so bots are not
// tipped off. Rate limit counts only validated submissions (bad input and
// honeypot hits do not consume the quota).
app.post('/api/public/apply', async (req, res) => {
  const body = req.body || {};
  // Honeypot: silently accept, insert nothing.
  if(typeof body.website === 'string' && body.website.trim() !== ''){
    return res.json({ ok: true });
  }
  const fail = (message) => res.status(400).json({ error: message });
  const optStr = (value, max) => {
    if(value === undefined || value === null || value === '') return '';
    if(typeof value !== 'string') return null;
    const s = value.trim();
    return s.length > max ? null : s;
  };
  if(!isUuid(body.schoolId)) return res.status(404).json({ error: 'School not found' });
  if(typeof body.name !== 'string' || !body.name.trim()) return fail('Student name is required');
  if(body.name.trim().length > 100) return fail('Student name must be 100 characters or fewer');
  if(typeof body.cls !== 'string' || !body.cls.trim()) return fail('Class is required');
  if(body.cls.trim().length > 50) return fail('Class must be 50 characters or fewer');
  if(typeof body.phone !== 'string' || !body.phone.trim()) return fail('Guardian phone is required');
  if(body.phone.trim().length > 20) return fail('Guardian phone must be 20 characters or fewer');
  const guardianName = optStr(body.guardianName, 200);
  const previousSchool = optStr(body.previousSchool, 200);
  const notes = optStr(body.notes, 200);
  if(guardianName === null || previousSchool === null || notes === null){
    return fail('Guardian name, previous school and notes must each be 200 characters or fewer');
  }
  if(publicRateLimited(publicApplyHits, clientIp(req) + '|' + body.schoolId, PUBLIC_APPLY_RATE_WINDOW_MS, PUBLIC_APPLY_RATE_MAX)){
    return res.status(429).json({ error: 'Too many applications from this device. Please try again later.' });
  }
  try{
    const schoolResult = await pool.query('SELECT id FROM schools WHERE id=$1', [body.schoolId]);
    if(!schoolResult.rows.length) return res.status(404).json({ error: 'School not found' });
    const data = stripProtectedFields({
      name: body.name.trim(), cls: body.cls.trim(), phone: body.phone.trim(),
      guardianName, previousSchool, notes, stage: 'Inquiry', source: 'Online form'
    });
    const result = await pool.query(
      'INSERT INTO records (school_id, collection, data) VALUES ($1,$2,$3) RETURNING id',
      [body.schoolId, 'admissions', JSON.stringify(data)]
    );
    auditLog(body.schoolId, null, 'public_apply', 'admissions', result.rows[0].id);
    res.json({ ok: true });
  }catch(e){
    console.error('public apply failed:', e);
    res.status(500).json({ error: 'Could not submit your application. Please try again.' });
  }
});

/* ================= GENERIC CRUD (scoped to caller's school, stored as JSON rows) ================= */
// v2.3.1 (P0-B): server-side attendance guard. An attendance row is
// {date, cls, records} where records maps studentId -> 'P'/'A'/'L'. The
// frontend now sanitises every save, but a direct API write could still
// store a foreign student key in a class row (a Class 8 student in a
// Class 6 row inflated the live dashboard to 2 present for 1 marked
// student). This drops such keys — and any non-P/A/L value — before the
// write, checking the key against the school's OWN students table, so a
// record can only ever name a student enrolled in that row's class.
// It DROPS rather than rejects: a 400 would block an otherwise valid save
// over one stale key, and the frontend self-heal already repairs rows the
// same way. Fail-open: if the students lookup itself errors, the write
// proceeds unchanged (an attendance save must never fail because the guard
// did). "Enrolled" ignores status, matching the frontend — a mark stored
// before a student went Inactive is history, not pollution. Safe for the
// staff-attendance sync: that goes through /api/settings, never this
// endpoint, and no other collection wires a sanitize hook.
async function sanitizeAttendanceRecords(schoolId, data){
  if(!data || typeof data!=='object' || !data.records || typeof data.records!=='object') return data;
  if(data.cls===undefined || data.cls===null || data.cls==='') return data;
  try{
    const result = await pool.query(
      'SELECT id, data FROM records WHERE school_id=$1 AND collection=$2 AND deleted_at IS NULL',
      [schoolId, 'students']
    );
    const enrolled = new Set();
    result.rows.forEach(r=>{
      if(r.data && String(r.data.cls)===String(data.cls)) enrolled.add(String(r.id));
    });
    const cleaned = {};
    Object.keys(data.records).forEach(sid=>{
      const v = data.records[sid];
      if((v==='P' || v==='A' || v==='L') && enrolled.has(String(sid))) cleaned[sid] = v;
    });
    return { ...data, records: cleaned };
  }catch(e){
    console.error('sanitizeAttendanceRecords failed (fail-open):', e);
    return data;
  }
}

function crud(collectionName, allowedRoles = { write: null }){
  const router = express.Router();
  const readFilter = allowedRoles.readFilter || null;
  const transform = allowedRoles.transform || null;
  // readRoles: allowlist for GET. When set, any other role gets 403 instead of
  // an (empty) filtered list — used for collections a role must not read at
  // all (e.g. Parents must never read payruns: staff salaries are confidential).
  const readRoles = allowedRoles.readRoles || null;
  // uniqueFields: per-collection uniqueness pre-check on POST (e.g. fees
  // studentId+month, payruns staffId+month). Best-effort guard against
  // duplicate records created by direct API calls; the frontend enforces
  // the same rule. NOT atomic under concurrent requests — see README.
  const uniqueFields = allowedRoles.uniqueFields || null;
  // sanitize: optional async (schoolId, data) => cleaned data, applied to
  // POST and PUT bodies before the write (v2.3.1: attendance only). It may
  // drop fields but must never throw — crud() treats a throw as fail-open.
  const sanitize = allowedRoles.sanitize || null;

  async function violatesUniqueness(schoolId, data){
    if(!uniqueFields || !uniqueFields.length) return false;
    try{
      const result = await pool.query(
        'SELECT data FROM records WHERE school_id=$1 AND collection=$2 AND deleted_at IS NULL',
        [schoolId, collectionName]
      );
      return result.rows.some(r => uniqueFields.every(f => String(r.data[f]) === String(data[f])));
    }catch(e){
      console.error(`crud ${collectionName} uniqueness check failed:`, e);
      return false; // never block a write because the guard itself errored
    }
  }

  // S12 (light): optional ?limit (default 500) and ?offset (default 0).
  // Defaults are unchanged from before; limit is capped at 1000.
  router.get('/', auth, async (req, res) => {
    if(readRoles && !readRoles.includes(req.user.role)) return res.status(403).json({ error: 'Not authorized for this action' });
    try{
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 1000);
      const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
      // v2.2 Trash: ?deleted=true lists soft-deleted rows, Admin only,
      // regardless of the collection's normal read roles. Same row shape as
      // a normal list, plus a deletedAt field. Normal reads are unchanged.
      if(req.query.deleted === 'true'){
        if(req.user.role !== 'Admin') return res.status(403).json({ error: 'Not authorized for this action' });
        const result = await pool.query(
          'SELECT id, data, deleted_at FROM records WHERE school_id=$1 AND collection=$2 AND deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT $3 OFFSET $4',
          [req.user.schoolId, collectionName, limit, offset]
        );
        return res.json(result.rows.map(r => ({ id: r.id, ...r.data, deletedAt: r.deleted_at })));
      }
      const result = await pool.query(
        'SELECT id, data FROM records WHERE school_id=$1 AND collection=$2 AND deleted_at IS NULL ORDER BY created_at ASC LIMIT $3 OFFSET $4',
        [req.user.schoolId, collectionName, limit, offset]
      );
      let rows = result.rows.map(r => ({ id: r.id, ...r.data }));
      if(readFilter) rows = rows.filter(row => readFilter(row, req.user));
      if(transform) rows = rows.map(row => transform(row, req.user));
      res.json(rows);
    }catch(e){ console.error(`crud ${collectionName} list failed:`, e); res.status(500).json({ error: 'Could not load data. Please try again.' }); }
  });

  router.post('/', auth, async (req, res) => {
    if(allowedRoles.write && !allowedRoles.write.includes(req.user.role)) return res.status(403).json({ error: 'Not authorized' });
    try{
      const dataWithOwner = { ...stripProtectedFields(req.body), ownerId: req.user.id };
      // v2.3.1 (P0-B): sanitise before the write (attendance: drop record
      // keys for students not enrolled in the row's class). Fail-open.
      let dataToSave = dataWithOwner;
      if(sanitize){
        try{ const s = await sanitize(req.user.schoolId, dataWithOwner); if(s && typeof s==='object') dataToSave = s; }
        catch(e){ console.error(`crud ${collectionName} sanitize failed (fail-open):`, e); }
      }
      if(await violatesUniqueness(req.user.schoolId, dataToSave)) return res.status(409).json({ error: 'A record with these details already exists' });
      const result = await pool.query(
        'INSERT INTO records (school_id, collection, data) VALUES ($1,$2,$3) RETURNING id, data',
        [req.user.schoolId, collectionName, JSON.stringify(dataToSave)]
      );
      auditLog(req.user.schoolId, req.user.id, 'create', collectionName, result.rows[0].id);
      res.json({ id: result.rows[0].id, ...result.rows[0].data });
    }catch(e){ console.error(`crud ${collectionName} create failed:`, e); res.status(500).json({ error: 'Could not save data. Please try again.' }); }
  });

  router.put('/:id', auth, async (req, res) => {
    if(allowedRoles.write && !allowedRoles.write.includes(req.user.role)) return res.status(403).json({ error: 'Not authorized' });
    try{
      let body = stripProtectedFields(req.body);
      // v2.3.1 (P0-B): sanitise attendance records on update too. The PUT
      // body usually carries only {records} — the row's class comes from
      // the stored row. Fail-open: any lookup error keeps the body as-is.
      if(sanitize && body.records && typeof body.records==='object'){
        try{
          const ex = await pool.query(
            'SELECT data FROM records WHERE id=$1 AND school_id=$2 AND collection=$3 AND deleted_at IS NULL',
            [req.params.id, req.user.schoolId, collectionName]
          );
          const cls = (body.cls!==undefined && body.cls!==null) ? body.cls : (ex.rows[0] ? ex.rows[0].data.cls : undefined);
          const s = await sanitize(req.user.schoolId, { cls, records: body.records });
          if(s && s.records && typeof s.records==='object') body = { ...body, records: s.records };
        }catch(e){ console.error(`crud ${collectionName} sanitize failed (fail-open):`, e); }
      }
      const result = await pool.query(
        `UPDATE records SET data = data || $1::jsonb WHERE id=$2 AND school_id=$3 AND collection=$4 AND deleted_at IS NULL RETURNING id, data`,
        [JSON.stringify(body), req.params.id, req.user.schoolId, collectionName]
      );
      if(!result.rows.length) return res.status(404).json({ error: 'Not found' });
      auditLog(req.user.schoolId, req.user.id, 'update', collectionName, req.params.id);
      res.json({ id: result.rows[0].id, ...result.rows[0].data });
    }catch(e){ console.error(`crud ${collectionName} update failed:`, e); res.status(500).json({ error: 'Could not update data. Please try again.' }); }
  });

  // S11: soft delete — sets deleted_at instead of removing the row. Reads
  // filter deleted rows out, so behaviour looks like a delete to the app,
  // but the data (and the audit trail) survives. S10: 404 when nothing was
  // deleted instead of a misleading {ok:true}.
  router.delete('/:id', auth, async (req, res) => {
    if(allowedRoles.write && !allowedRoles.write.includes(req.user.role)) return res.status(403).json({ error: 'Not authorized' });
    try{
      const result = await pool.query(
        'UPDATE records SET deleted_at = now() WHERE id=$1 AND school_id=$2 AND collection=$3 AND deleted_at IS NULL RETURNING id',
        [req.params.id, req.user.schoolId, collectionName]
      );
      if(!result.rows.length) return res.status(404).json({ error: 'Not found' });
      auditLog(req.user.schoolId, req.user.id, 'delete', collectionName, req.params.id);
      res.json({ ok: true });
    }catch(e){ console.error(`crud ${collectionName} delete failed:`, e); res.status(500).json({ error: 'Could not delete data. Please try again.' }); }
  });

  // v2.2 Trash — restore: clears deleted_at, but ONLY for a row that is
  // currently soft-deleted, in the caller's own school and collection.
  // Role-gated exactly like a write (PUT/DELETE) on this collection.
  // A client cannot restore through a normal PUT: stripProtectedFields()
  // removes deleted_at from every CRUD body, so this dedicated endpoint is
  // the only way a row comes back. 404 when the row does not exist or was
  // never deleted (same "not found" answer either way — no probing).
  router.post('/:id/restore', auth, async (req, res) => {
    if(allowedRoles.write && !allowedRoles.write.includes(req.user.role)) return res.status(403).json({ error: 'Not authorized' });
    try{
      const result = await pool.query(
        'UPDATE records SET deleted_at = NULL WHERE id=$1 AND school_id=$2 AND collection=$3 AND deleted_at IS NOT NULL RETURNING id, data',
        [req.params.id, req.user.schoolId, collectionName]
      );
      if(!result.rows.length) return res.status(404).json({ error: 'Not found' });
      auditLog(req.user.schoolId, req.user.id, 'restore', collectionName, req.params.id);
      res.json({ id: result.rows[0].id, ...result.rows[0].data });
    }catch(e){ console.error(`crud ${collectionName} restore failed:`, e); res.status(500).json({ error: 'Could not restore data. Please try again.' }); }
  });

  // v2.2 Trash — purge ("Delete forever"): a REAL hard DELETE, Admin only,
  // and only for a row that is already soft-deleted. A live row can never
  // be purged — it must go through the Trash first, so a mistaken click
  // cannot wipe live data. 404 when the row does not exist or is not deleted.
  router.post('/:id/purge', auth, requireRole('Admin'), async (req, res) => {
    try{
      const result = await pool.query(
        'DELETE FROM records WHERE id=$1 AND school_id=$2 AND collection=$3 AND deleted_at IS NOT NULL RETURNING id',
        [req.params.id, req.user.schoolId, collectionName]
      );
      if(!result.rows.length) return res.status(404).json({ error: 'Not found' });
      auditLog(req.user.schoolId, req.user.id, 'purge', collectionName, req.params.id);
      res.json({ ok: true });
    }catch(e){ console.error(`crud ${collectionName} purge failed:`, e); res.status(500).json({ error: 'Could not permanently delete data. Please try again.' }); }
  });

  return router;
}

app.use('/api/students', crud('students', {
  write: ['Admin','Teacher'],
  readFilter: (row, user) => user.role !== 'Parent' || String(row.id) === String(user.linkedStudentId)
}));
app.use('/api/staff', crud('staff', {
  write: ['Admin','Accountant'],
  readFilter: (row, user) => user.role !== 'Parent'
}));
app.use('/api/fees', crud('fees', {
  write: ['Admin','Accountant'],
  readFilter: (row, user) => user.role !== 'Parent' || String(row.studentId) === String(user.linkedStudentId),
  uniqueFields: ['studentId','month']
}));
app.use('/api/expenses', crud('expenses', {
  write: ['Admin','Accountant'],
  readFilter: (row, user) => user.role !== 'Parent'
}));
app.use('/api/attendance', crud('attendance', {
  write: ['Admin','Teacher'],
  // v2.3 (P1-1): one row per class per date — a retried/double-tapped save
  // must not create a duplicate row (the old duplicates inflated the
  // dashboard present-count). Frontend also dedupes + guards double-tap.
  uniqueFields: ['date','cls'],
  // v2.3.1 (P0-B): drop record keys for students not enrolled in the row's
  // class, on create and on update (see sanitizeAttendanceRecords).
  sanitize: sanitizeAttendanceRecords,
  transform: (row, user) => {
    if(user.role === 'Parent' && row.records && typeof row.records === 'object'){
      const own = user.linkedStudentId ? row.records[user.linkedStudentId] : undefined;
      return { ...row, records: own !== undefined ? { [user.linkedStudentId]: own } : {} };
    }
    return row;
  }
}));
app.use('/api/homework', crud('homework', { write: ['Admin','Teacher'] }));
app.use('/api/notices', crud('notices', { write: ['Admin','Teacher'] }));
app.use('/api/events', crud('events', { write: ['Admin','Teacher'] }));
app.use('/api/complaints', crud('complaints', {
  write: null,
  readFilter: (row, user) => user.role !== 'Parent' || row.ownerId === user.id
}));
app.use('/api/admissions', crud('admissions', {
  write: ['Admin'],
  readFilter: (row, user) => user.role !== 'Parent'
}));
app.use('/api/library', crud('library', { write: ['Admin','Teacher'] }));
app.use('/api/transport', crud('transport', { write: ['Admin'] }));
app.use('/api/exams', crud('exams', { write: ['Admin','Teacher'] }));
app.use('/api/registrations', crud('registrations', {
  write: ['Admin','Accountant'],
  readFilter: (row, user) => user.role !== 'Parent' || String(row.studentId) === String(user.linkedStudentId)
}));
app.use('/api/materialcharges', crud('materialcharges', {
  write: ['Admin','Accountant'],
  readFilter: (row, user) => user.role !== 'Parent' || String(row.studentId) === String(user.linkedStudentId)
}));
app.use('/api/timetables', crud('timetables', { write: ['Admin','Teacher'] }));
// New collections (v2.1) — same response shapes as the collections above.
// Parent visibility (fix-up 2026-12-08; certificates added v2.4): results,
// bookloans and certificates are filtered to the parent's own linked child
// (same pattern as fees); payruns are blocked for Parents entirely
// for Parents entirely (403 — staff salaries are confidential, a filtered
// empty list would still confirm the endpoint shape and invite probing).
app.use('/api/results', crud('results', {
  write: ['Admin','Teacher'],
  readFilter: (row, user) => user.role !== 'Parent' || String(row.studentId) === String(user.linkedStudentId)
})); // stored exam marks (per student / exam / subject)
app.use('/api/payruns', crud('payruns', {
  write: ['Admin'],
  readRoles: ['Admin','Teacher','Accountant'],
  uniqueFields: ['staffId','month']
})); // monthly salary payments ("who was paid, which month")
app.use('/api/bookloans', crud('bookloans', {
  write: ['Admin','Teacher'],
  readFilter: (row, user) => user.role !== 'Parent' || String(row.studentId) === String(user.linkedStudentId)
})); // library loans (borrower, due date, return)
// v2.4 — issued school certificates (leaving / bonafide / character).
// Same pattern as results/bookloans: Admin/Teacher write, Parents read
// only their own linked child's certificates. certNo is unique per
// school (409 on a duplicate) so a number is never issued twice.
app.use('/api/certificates', crud('certificates', {
  write: ['Admin','Teacher'],
  readFilter: (row, user) => user.role !== 'Parent' || String(row.studentId) === String(user.linkedStudentId),
  uniqueFields: ['certNo']
}));
// v2.4 Staff Leave — same JSONB records pattern as every other collection:
// no schema change, no migration. Writes are Admin-only (see header note:
// no user↔staff link exists, so a non-Admin's "own" record cannot be
// verified — opening Teacher/Accountant writes would let any teacher
// create or decide leave for any staff member). Parents get 403 via
// readRoles. Teacher/Accountant reads filter to the staff record linked to
// their login (user.linkedStaffId — does not exist today, so they read
// nothing rather than another member's leave; if the link is ever added,
// this filter scopes them automatically). Approve/reject is an Admin-only
// status change, enforced by the write-role gate (only Admin can PUT) and
// hidden from non-Admins in the frontend.
app.use('/api/leaves', crud('leaves', {
  write: ['Admin'],
  readRoles: ['Admin','Teacher','Accountant'],
  readFilter: (row, user) => user.role === 'Admin' || (user.linkedStaffId && String(row.staffId) === String(user.linkedStaffId))
})); // staff leave requests (type, dates, reason, status, admin note)
// School-wide settings that used to live only on one device (fee structure,
// classes/sections, academic year, grade scale, staff attendance, payment
// details, setup state, roll counter). One record per school; Admin writes,
// Admin/Teacher/Accountant read. Parents never read it — they do not need
// the fee structure, and it must not reach a parent's browser.
app.use('/api/settings', crud('settings', {
  write: ['Admin'],
  readRoles: ['Admin','Teacher','Accountant']
}));

// v2.2 Activity log — read-only view of the audit trail for this school.
// Admin only; newest first. userName comes from a JOIN on users; a null
// user (public-form actions, or a user deleted since) reads 'System / public
// form'. ?limit= (default 200, cap 500) and ?offset= (default 0).
app.get('/api/audit-logs', auth, requireRole('Admin'), async (req, res) => {
  try{
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const result = await pool.query(
      `SELECT a.id, a.action, a.collection, a.record_id, a.created_at, u.name AS user_name
       FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id
       WHERE a.school_id=$1 ORDER BY a.created_at DESC LIMIT $2 OFFSET $3`,
      [req.user.schoolId, limit, offset]
    );
    res.json(result.rows.map(r => ({
      id: r.id, action: r.action, collection: r.collection, recordId: r.record_id,
      userName: r.user_name || 'System / public form', createdAt: r.created_at
    })));
  }catch(e){ console.error('audit-logs failed:', e); res.status(500).json({ error: 'Could not load activity log. Please try again.' }); }
});

app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'Minhas Academy ERP API is running (Postgres edition).' });
});

app.get('/api/health', async (req, res) => {
  try{
    await pool.query('SELECT 1');
    res.json({ status: 'ok', database: 'connected', uptimeSeconds: Math.floor(process.uptime()) });
  }catch(e){
    console.error('health check failed:', e);
    res.status(500).json({ status: 'error', database: 'unreachable' });
  }
});

app.listen(PORT, () => console.log(`Minhas ERP backend (Postgres) running on port ${PORT}`));
