# Minhas Academy ERP — Backend (Postgres Edition, Free to Deploy)

Ye backend ka **v2** hai — pehle wala JSON file (`db.json`) use karta tha jo redeploy pe delete ho sakti thi. Ab data **asal PostgreSQL database** (Supabase, free) mein save hota hai — **permanent, safe, redeploy se kabhi nahi udta.**

---

## STEP 1 — Free Database Banayen (Supabase)

1. **supabase.com** pe jayen → free account banayen.
2. **New Project** banayen (naam kuch bhi, e.g. `minhas-erp`), ek strong database password set karen — **ise likh lein, baad mein chahiye hoga**.
3. Project ban jane ke baad, left sidebar mein **SQL Editor** kholen.
4. Is folder ki `schema.sql` file kholen, **pura content copy karen**, SQL Editor mein paste karen, aur **Run** dabayen.
   - Ye aapke database mein zaroori tables bana dega (schools, users, records).
5. Ab **Project Settings → Database** mein jayen → **Connection String** section → **URI** tab select karen → "Connection Pooling" wala string copy karen (port `6543` wala, transaction mode).
   - Ye kuch aisa dikhega:
     `postgresql://postgres.xxxxx:[PASSWORD]@aws-0-region.pooler.supabase.com:6543/postgres`
   - `[PASSWORD]` ki jagah apna Step 2 wala password daal dein.
   - **Ise save kar lein — yehi aapka `DATABASE_URL` hai.**

---

## v2.1 UPGRADE — pehle migration, phir deploy (agar database pehle se live hai)

Agar aapka database pehle se bana hua hai (v2.0 se live hai), to **naya code deploy karne se PEHLE** migration chalana lazmi hai — warna naya server `deleted_at` / `audit_logs` / naye users columns na milne pe 500 dega.

1. Supabase → **SQL Editor** kholen → New Query.
2. Is folder ki `migration-001-missing-columns.sql` file kholen, **pura content copy karen**, paste karen, **Run** dabayen.
   - Ye 5 columns add karta hai: `schools.logo_image`, `users.linked_student_id`, `users.assigned_class`, `users.email`, `users.phone`.
   - `records` table mein `deleted_at` add karta hai (soft delete ke liye) aur nayi `audit_logs` table banata hai.
   - Username ko global unique se **per-school unique** karta hai (do alag schools dono ka `admin` username rakh sakte hain).
   - Dobara chalana safe hai (har statement `IF NOT EXISTS` / `IF EXISTS` use karti hai).
   - ⚠️ Aakhri step (per-school unique index) **fail ho sakta hai** agar live database mein do alag schools ka username pehle se same hai. Aisa ho to migration file mein likhi hui query se duplicates dhoondhen, Supabase Table Editor mein un mein se ek ka username badal dein, phir sirf wo aakhri line dobara chalayen.
3. **Uske baad** naya code deploy karen (neeche Step 2) — Render pe `JWT_SECRET`, `OWNER_SIGNUP_KEY` aur `ALLOWED_ORIGINS` set karna na bhoolen.

Naye database ke liye (pehli dafa setup): sirf `schema.sql` chalana kaafi hai — us mein sab kuch pehle se hai, migration ki zaroorat nahi.

---

## STEP 2 — Backend Deploy Karen (Render.com)

1. **github.com** pe free account banayen (agar nahi hai).
2. Is `minhas-erp-backend` folder ki files ek naye GitHub repo mein upload karen.
3. **render.com** pe free account banayen → **New +** → **Web Service** → apna repo connect karen.
4. Settings:
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** Free
5. **Environment Variables** mein ye add karen:
   - `DATABASE_URL` = Step 1 se mila hua connection string
   - `JWT_SECRET` = koi bhi lamba random string (e.g. `minhas2026-secret-key-xyz-789`)
     ⚠️ **LAZMI hai — iske baghair server start hi nahi hoga (v2.1 se).** Kabhi bhi README wali example value use na karen; apni khud ki lambi random value banayen (kam az kam 32 characters, letters + numbers + symbols). Ye secret janta hai wo kisi bhi school ke liye Admin token bana sakta hai.
   - `OWNER_SIGNUP_KEY` = koi bhi lamba random string (signup gate ki key)
     ⚠️ **LAZMI hai.** Agar ye set nahi hai to internet pe koi bhi shakhs `POST /api/auth/signup` se apna school bana sakta hai. Sirf aap ko ye key pata honi chahiye; naye school banate waqt aap ye key `ownerKey` field mein bhejte hain.
   - `ALLOWED_ORIGINS` = frontend ki URL(s), comma se alag (e.g. `https://minhas-academy-erp.vercel.app`)
     Frontend host hote hi ye set kar dein — is se sirf aapki website hi API ko call kar sakegi. Jab tak ye set nahi hai, CORS khula rehta hai (pilot ke liye theek hai, production ke liye nahi) aur server start hote waqt warning print karta hai.
6. **Create Web Service** dabayen. 2-3 minute mein live URL milega:
   `https://minhas-erp-backend.onrender.com`

Ye URL hi aapka **API base URL** hai — isay `/api` ke sath frontend mein use karen:
`https://minhas-erp-backend.onrender.com/api`

---

## API endpoints (v2.1)

Base URL: `https://minhas-erp-backend.onrender.com/api` — sab routes (health aur `/` ke ilawa) ko `Authorization: Bearer <token>` header chahiye.

**Auth**
- `POST /api/auth/signup` — naya school + pehla Admin. Body: `schoolName, adminName, username, password` (password kam az kam 8 characters), optional `email, phone`, aur agar `OWNER_SIGNUP_KEY` set hai to `ownerKey` bhi. Username doosre school se takra sakta hai — har school ke andar unique hona kaafi hai.
- `POST /api/auth/login` — Body: `username, password`. 5 ghalat koshishon (15 minute mein, per IP + username) ke baad `429 Too many failed attempts` milta hai. Kamyab login counter clear kar deta hai.
- `GET /api/auth/me` — apni profile + school.
- `POST /api/auth/create-user` — Admin, apne school ke liye naya login banaye. Body: `name, username, password, role` (Admin/Teacher/Parent/Accountant), optional `linkedStudentId` (Parent ke liye), `assignedClass` (Teacher ke liye), `email, phone`. Username sirf **apne school ke andar** unique hona chahiye.
- `POST /api/auth/change-password` — apna password badlen. Body: `currentPassword, newPassword` (kam az kam 8 characters). Ghalat current password pe `401` milta hai. (Settings ke Change Password fields isi se jurrte hain.)
- `POST /api/auth/reset-password` — sirf Admin. Kisi locked-out user ka password reset kare. Body: `userId, newPassword` (kam az kam 8 characters). User **admin ke apne school ka** hona chahiye, warna `404`. Koi email service nahi hai — naya password user ko WhatsApp ya mulaqat mein dena hota hai.

**School / branding**
- `GET /api/school`, `PUT /api/school` (Admin) — naam, tagline, colours, `logoImage` waghera.

**Collections (generic CRUD — har ek mein GET list, POST create, PUT /:id, DELETE /:id)**
students, staff, fees, expenses, attendance, homework, notices, events, complaints, admissions, library, transport, exams, registrations, materialcharges, timetables — **aur v2.1 mein naye:**
- `/api/results` — Admin/Teacher likh sakte hain. Exam marks store karne ke liye (per student / exam / subject). Parent sirf apne linked bachay ke results dekh sakta hai (backend `readFilter`).
- `/api/payruns` — sirf Admin. Monthly salary payments ("kis ko, kis month ki salary mili"). Parent ko GET pe `403` milta hai — staff salaries confidential hain.
- `/api/bookloans` — Admin/Teacher. Library loans (borrower, due date, return). Parent sirf apne bachay ke loans dekh sakta hai.
- `/api/settings` — school-wide settings (fee structure, classes/sections, academic year, grade scale, staff attendance, payment details, setup state, roll counter) — ek record per school. Sirf Admin likh sakta hai; Admin/Teacher/Accountant parh sakte hain; Parent ko `403` milta hai. Frontend isay cloud mode mein load karta hai aur har change pe upsert karta hai, taake fee structure office PC pe set karne ke baad teacher ke phone pe bhi wahi ho. `parentUrdu` is mein nahi hai — wo per-device preference hai, sirf local snapshot mein rehti hai.

List calls mein optional pagination: `GET /api/students?limit=100&offset=0` — default `limit=500`, `offset=0`, maximum limit 1000. Bina params ke purana behaviour waisa ka waisa hai.

**Health**
- `GET /api/health` — `{"status":"ok","database":"connected","uptimeSeconds":12345}`. Database down ho to 500 + `{"status":"error","database":"unreachable"}` (koi database error text bahar nahi jata).

## Security notes (v2.1)

- **Tokens 7 din ke hain** (pehle 30 din the). Token frontend mein `localStorage` mein store hota hai — is liye frontend ko user ka likha hua data **kabhi bina escape kiye HTML mein nahi dalna chahiye** (XSS se token chori ho sakta hai). Frontend builder is side ko fix kar raha hai.
- **Password kam az kam 8 characters** — server pe har jagah enforce hota hai (signup, create-user, change-password, reset-password).
- **Delete asal mein delete nahi karta** — record `deleted_at` ke sath mark hota hai (soft delete) aur list mein nazar nahi aata. Galti se delete hua data database mein mehfooz rehta hai.
- **Audit log** — har create/update/delete aur har admin user action (`create_user`, `reset_password`) `audit_logs` table mein likha jata hai (kaun, kab, kis school mein, kya badla). Agar audit likhna fail bhi ho jaye to asal kaam nahi rukta.
- **Error messages generic hain** — server kabhi database ka error text bahar nahi bhejta (detail sirf Render logs mein jata hai).
- **Parent visibility:** `results` / `bookloans` mein parent sirf apne linked bachay ka data dekh sakta hai (backend `readFilter`, fees jaisa); `payruns` parent ke liye bilkul band hai (`403` — salaries confidential hain); `settings` bhi parent nahi parh sakta. Frontend mein Exams view parent ke liye sirf apne bachay ka result card dikhata hai — na all-students dropdown, na class result sheet.
- **Uniqueness guards (server-side):** `POST /api/fees` doosra record same `studentId`+`month` pe `409` deta hai; `POST /api/payruns` same `staffId`+`month` pe `409`. Ye pre-check hai — ek hi waqt mein do parallel requests phir bhi duplicate bana sakti hain (poori atomicity ke liye database constraint chahiye, jo JSONB fields pe is schema mein nahi hai).
- **Challan arrears:** ab asal per-month fee records se gina jata hai (har guzray hue month ki expected tuition minus us month mein paid) — `student.dues` se nahi. Jin months ka koi fee record nahi, un ke liye current monthly fee use hoti hai; registration/material charges kabhi arrears mein nahi gine jatay.

---

## STEP 3 — Test Karen

Browser mein ye URL kholen: `https://your-app.onrender.com/api/health`

Agar ye dikhe:
```json
{"status":"ok","database":"connected","uptimeSeconds":12345}
```
To sab theek hai — database se connection ho raha hai.

---

## Local test karne ke liye (apne computer pe)

```bash
npm install
cp .env.example .env
# .env mein apna DATABASE_URL aur JWT_SECRET daal dein
npm start
```

---

## Kyun ye pehle se behtar hai

| | Purani version (lowdb) | Ye version (Postgres/Supabase) |
|---|---|---|
| Data redeploy pe | Delete ho sakta tha | Hamesha mehfooz rehta hai |
| Multiple schools ek sath | Slow ho sakta tha | Database isi ke liye bana hai |
| Backup | Manual | Supabase khud automatic backups deta hai |
| Cost | Free | Free (Supabase free tier: 500MB, kaafi schools ke liye kaafi hai) |

---

## Free tier ki limits (honest info)

- **Supabase free tier:** 500MB database storage, 2GB bandwidth/month. Chhoti se medium schools ke liye (jab tak aap thousands of schools na le lein) kaafi hai.
- **Render free tier:** thori der inactive rehne pe "so jata hai", agli request pe 20-30 second mein jaag jata hai. Paid tier ($7/month) lagane se ye khatam ho jata hai — jab revenue aana shuru ho to yahi pehla upgrade hona chahiye.

---

## Ab bhi jo baaki hai (production ke liye zaroori)

1. **Real-world testing** — khud kam az kam 1-2 hafte use karen, apna asal data dalen, dekhen kuch tootay to nahi.
2. **Payment/subscription system** — abhi koi automated billing nahi hai. Shuru mein manual (JazzCash/bank transfer + aap khud access dein) chal sakta hai.
3. **Terms of Service / Privacy Policy** — agar real schools ka data rakh rahe hain, ye legally zaroori hai.
4. **Password reset flow** — ✅ v2.1 mein ho gaya: Admin `POST /api/auth/reset-password` se kisi bhi user ka password reset kar sakta hai, aur user khud `POST /api/auth/change-password` se badal sakta hai. (Koi email service nahi hai — naya password WhatsApp/mulaqat se dena hota hai.)
5. **Rate limiting / abuse protection** — ✅ v2.1 mein ho gaya: login/signup pe 5 ghalat koshishen per 15 minute per IP+username, phir 429. CORS bhi `ALLOWED_ORIGINS` allowlist se band hai (jab tak set na ho, khula rehta hai + warning aati hai).
6. **Soft delete + audit log** — ✅ v2.1 mein ho gaya (upar Security notes dekhen).

Ye sab "nice to have future upgrades" hain, **critical data-loss wala masla (jo sabse bara tha) is version mein fix ho chuka hai.**
