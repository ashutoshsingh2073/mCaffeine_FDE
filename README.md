# mCaffeine_FDE: Purchase Order approval tool

**Admission number:** `<ADMISSION NUMBER>` · **Name:** Ashutosh Singh

A small internal web app that replaces the inbox-and-spreadsheet Purchase Order (PO) process:

- creators upload a PO PDF, the app reads it and checks the numbers, and the creator reviews and submits it;
- a Finance approver approves it, or rejects it with a reason;
- every decision is recorded with who and when, and the original PDF is stored safely.

## Live app and test logins

**Live URL:** https://po-tool-5a0j.onrender.com/login

> It runs on Render's free plan, which sleeps when idle. The first request after a quiet period can take 30–60 seconds.

| Username | Role | Password | Why it exists |
|---|---|---|---|
| `creator1` | Creator | `jv5PRCepDcN_dXgb` | Raises POs |
| `creator2` | Creator | `OlXhDIR1N9kHpPNf` | Shows that creators can't see each other's POs |
| `approver1` | Approver | `GkeweBxIBxZ0-5r5` | Decides POs |
| `lead1` | Creator + Approver | `fWE7PUT2uxGhGNPz` | Shows that nobody can approve their own PO |

## What works

| Part | Status |
|---|---|
| Core A: login, roles, approval workflow, action history | Done |
| Core B: public deployment, hosted DB, object storage, `/health`, friendly errors, logs, secrets | Done |
| Part 1 L1: digital PDF → PO number, date, vendor, total, all checks, editable form, method saved and shown | Done |
| Part 1 L2: line items (SKU, description, quantity, unit price, line total) in an editable table | Done |
| Optional OCR challenge | **Not on the live site.** A working attempt is in the `feature/ocr` branch (see [OCR](#ocr-in-the-featureocr-branch)) |

**No seeded PO data.** Creators make POs by uploading a PDF (read automatically) or by typing into the same form. Only the four users are seeded, with `npm run seed:users`.

The parser is tested against:
- **A 10-file test pack** (`backend/test/fixtures/po-test-pack/`, with `expected_results.json`). It covers the four kinds of brief sample plus:
  - wrong line totals,
  - wrapped descriptions,
  - a 3-page PO with 40 items,
  - missing and invalid fields,
  - a PO with no line items,
  - a signed scan, a phone photo and a garbled text layer.
- **Five more PO layouts made for this project** (`backend/test/fixtures/new-layouts/`):
  - a boxed grid,
  - a right-hand info block,
  - a landscape 2-page PO with an MRP column,
  - labels above their values,
  - a typewriter-style layout.

## The workflow

```
            submit (creator)              approve (approver, not the creator)
  DRAFT ───────────────────▶ SUBMITTED ─────────────────────────▶ APPROVED (final)
                                 │
                                 │ reject + reason (approver, not the creator)
                                 ▼
                             REJECTED ──── creator edits the same PO and resubmits ───▶ SUBMITTED
```

- A creator can edit a PO only while it is DRAFT or REJECTED. SUBMITTED and APPROVED POs are locked.
- Every submit, resubmit, approve and reject writes one history entry: who, what, server time and remark. The entry is written in the same database transaction as the status change. History is shown on the PO page and is append-only.
- Approvers see a "Waiting for a decision" list of SUBMITTED POs from all creators. Approvers never edit PO contents.
- Lists and PO pages refresh themselves while the tab is visible: lists every 15 s, a PO page every 10 s, and immediately when you come back to the tab. When someone else approves a PO, the buttons disappear without a manual reload.

## Checks (run on the server; submit is blocked until they pass)

1. **Required fields:** PO number, date, vendor and total.
2. **Valid numbers:**
   - quantity and unit price must be positive;
   - `₹1,24,500.00`, `Rs. 124500`, `INR 1,24,500` and `124,500` all parse to the same value.
3. **Line maths:** quantity × unit price = line total, within ₹1.
4. **PO maths:** sum of line totals = PO total, within ₹1. A PO with no line items shows **"Line items not checked"** and can't be submitted until lines are added.
5. **No duplicates:**
   - the PO number has a `UNIQUE` constraint in the database (any status, any creator), stored normalised (trimmed, single spaces, uppercase);
   - a duplicate gets `409` with "This PO number already exists", without saying whose PO it is;
   - the creator is warned as soon as the PDF is read, before saving.

The same check code (`backend/src/validation/poChecks.js`) runs in three places: when a PDF is read, on save, and again on submit. On submit the server checks **the values stored in the database**, not what the browser sent.

Money is stored as integer paise, never floats. Dates are stored as `YYYY-MM-DD` and shown as `DD-MM-YYYY`. Accepted date formats are `15-11-2026`, `15/11/2026`, `15.11.2026`, `15 Nov 2026` and `15 November 2026`, always read day-month-year.

Values are never silently corrected:
- A value that wasn't found is left empty and highlighted yellow.
- A wrong value is shown exactly as printed, and the failing field is highlighted red.
- The printed total is never replaced by the calculated one. If the creator changes the total that was read from the PDF, the approver sees both totals.

## Architecture

```
 Browser (React SPA, Vite build)
   │  HTTPS, same origin, httpOnly session cookie
   ▼
 Render free web service: ONE Node 22 / Express 5 process
   ├── serves frontend/dist (static files)
   ├── /health ─────────────────────────────── SELECT 1 ──▶ Supabase Postgres
   ├── /api/auth   login / logout / me
   ├── /api/pos    create, edit, submit, approve, reject, open PDF, read PDF
   ├── /api/approvals   SUBMITTED POs for approvers
   │       │
   │       ├── PDF reading: worker thread (pdf.js), one PDF at a time, capped memory and time
   │       ├── permission rules: src/policies/poPolicy.js
   │       └── checks: src/validation/poChecks.js
   │
   ├── pg pool ──────────────────────────────────────────▶ Supabase Postgres
   │        users, purchase_orders, po_line_items, po_history, revoked_sessions
   │        (UNIQUE po_number, CHECK constraints, workflow triggers,
   │         append-only history trigger, RLS on)
   └── supabase-js (service-role key, server only) ──────▶ Supabase Storage
            private bucket "po-pdfs", random file names, 60 s signed links
```

### Request journey: from clicking "Upload" to the response

1. **Browser.** The creator picks a PDF (max 5 MB) on the New PO page. The browser posts it to `POST /api/pos/extract` with the session cookie. Nothing is saved yet: this only reads the PDF.
2. **Backend: checks before anything else.**
   - `requireAuth` verifies the JWT in the cookie and loads the user **fresh from the database** (roles, active, not logged out). Otherwise: `401`.
   - `requireCreator`: otherwise `403`.
   - The PDF-reading rate limit applies.
   - multer keeps the upload **in memory only** (never on disk). A file over 5 MB gets `413` "The PDF must be 5 MB or smaller".
   - The first bytes must be `%PDF-`; a renamed text file gets `400`.
   - Password-protected and damaged PDFs are refused with a clear message.
3. **Reading.**
   - A worker thread runs pdf.js with a memory cap and a 15 s timeout. Only one PDF is read at a time; others wait their turn (at most 5 waiting, 20 s each), and when the wait is too long the creator gets a friendly message.
   - The text and positions go to the parser (`parsePo.js`), then to the shared checks.
   - The server decides the method (`text_layer` or `manual`). It returns the fields, highlights, checks, a duplicate warning, and a signed **reading receipt** (HMAC of the file's SHA-256, the user, the method and the total read; valid 8 h).
4. **The creator reviews and edits, then clicks Save or Save & submit.** `POST /api/pos` (multipart: the fields as JSON, the same PDF, the receipt).
   - The server re-validates everything.
   - The receipt is valid only for that exact file and user. Without a valid receipt the PO is saved as `manual`, so the browser can't claim a method.
   - An expired receipt asks the creator to read the PDF again, instead of silently saving it as manual.
5. **Storage.** The PDF is uploaded to the **private** Supabase bucket `po-pdfs` as `pos/<random-uuid>.pdf`.
6. **Database.**
   - One transaction inserts the PO and its line items.
   - If the PO number already exists, the unique constraint refuses it: the uploaded file is **deleted again** and the response is `409`.
   - Submitting then runs the checks on the stored values and changes the status. The history entry is written in the same transaction.
7. **Response.** `201` with the saved PO. Its PDF opens later via `GET /api/pos/:id/pdf`: the server checks permission first, then returns a **60-second signed URL**.

Every step logs one JSON line (timestamp, level, message, ids, never passwords or file contents), which shows in Render's log viewer.

## Readable vs unreadable PDFs

- pdf.js extracts the text layer with positions.
- `textQuality()` in `parsePo.js` measures **what share of the characters** form plausible tokens: words with vowels, numbers, amounts, dates, codes like `HY-501`. A long garbled layer still fails, because the check is about whether the text makes sense, not how much there is.
- The PDF is **unreadable** when:
  - it has fewer than 5 text tokens (a scan or photo has none) → `no_text`;
  - under 80% of the characters are plausible (garbled font maps, as in sample 4) → `garbled`;
  - the text has no PO landmark at all: no PO-number/date/vendor/total label and no line-item table → `not_a_po`.
- An unreadable PDF shows **"This PDF can't be read automatically, please enter the details by hand"**. The form is **emptied**: values from a previously read PDF are cleared, never left behind. The creator types the details, and the PO is saved as `manual`.

How a readable PDF is parsed (general rules, nothing specific to a sample file):
- Words are grouped into lines and phrases by position.
- Header labels are matched with patterns, for example:
  - PO number: "PO Number", "Order No.", "P.O. #", "Purchase Order No.";
  - date: "PO Date", "Order Date" (not "Delivery Date");
  - vendor: "Vendor", "Supplier";
  - total: "Total", "PO Total", "Grand Total".
- The value is taken to the right of the label or below it, which also works inside boxed grids.
- The line-item table is found from its header row, whose columns are classified by keyword (SKU/Item Code, Description, Qty, Rate/Unit Price, Amount). Extra columns such as `Sr.`, `HSN`, `UOM` and `MRP` are ignored.
- Rows are assigned to columns by position. Descriptions that wrap onto the next line are joined.
- Multi-page tables, repeated headers and "carried forward / brought forward" lines are handled.

## OCR (in the `feature/ocr` branch)

OCR is not on the live site. A scanned or garbled PDF shows a clear message, and the creator enters the details by hand.

A working attempt is in the `feature/ocr` branch. It uses pdfjs-dist and tesseract.js, and the same parser and checks as text PDFs.

Why it is not in main (measured with Render free-plan limits):
- 48-75 seconds for a one-page scan
- the server reached 453 MB of the 512 MB limit
- some amounts were read wrongly on scanned pages (3 in sample 03 and 8 in sample 09). All of them were highlighted for review.

**How it works:**
1. A PDF goes to OCR only when the text layer is unreadable (`no_text`, `garbled`, or almost no text).
2. The upload answers at once with `202` and a job id. The browser shows **"Reading the scanned PDF, this can take a minute"** and polls. The form stays editable, and anything the creator types is never overwritten. If they typed first, a "Fill the empty fields from the scan" button fills only the empty fields.
3. A separate child process renders one page at a time with pdfjs-dist + `@napi-rs/canvas` (250 dpi, at most 6.5 megapixels per page). This keeps the main server responsive.
4. Each page image is cleaned up:
   - lighting is evened out;
   - the dark background around a phone photo is removed;
   - contrast is stretched;
   - the tilt is measured and the page straightened;
   - the image is cropped to the ink.
5. tesseract.js reads the page with the English model kept in the repo (`backend/tessdata/eng.traineddata.gz`), so nothing is downloaded at runtime.
6. The words, with Tesseract's confidence, go through **the same parser and the same checks** as a digital PDF.

**Limits that protect the server:**
- 1 OCR job at a time, at most 3 waiting, 1 per creator (a new file cancels the old job);
- at most 5 pages;
- 150 s per page and 420 s per PDF;
- the process is killed above 380 MB of private memory;
- OCR is paused while a digital PDF is being read;
- the job is cancelled when the creator leaves or closes the page.

**How OCR mistakes are caught.** OCR confuses ₹ with `2`, `%`, `X` or `¥`, `0` with `O`, `1` with `l`, `5` with `S` and `8` with `B`. Values are **never** corrected automatically. Instead:
- a value is highlighted orange when its confidence is below 85;
- a value is highlighted when a letter sits between digits (`PO-2O26`) or a number field contains a stray character (`%2,750.00`);
- the line and total maths checks catch wrong digits;
- the banner says **"This was read from a scan. Please check every value."**;
- a scan too poor to use (mean confidence under 50, or no PO found) shows the same can't-be-read message with an empty form.

**Results on the scans in the test pack:**

| File | Correct | Wrong (all highlighted) | Not read |
|---|---|---|---|
| 03 signed scan (same PO number as 01) | 21 | 3 (total and 2 amounts; ₹ read as `¥`/`X`) | 0 |
| 09 faint, tilted phone photo | 16 | 8 (the amounts: ₹ read as `%`/`X`/`3`) | 0 |
| 10 garbled text layer | 19 | 0 | 0 |

In every file, the PO number, date, vendor, SKUs, descriptions and quantities were all read correctly. File 03 is refused as a duplicate of 01 on save (`409`).

On 27 synthetic scans and photos of the other test POs: 959 values were correct, 80 wrong and 34 not read, and **no wrong value went unnoticed**.

**Where it fails:**
- the English model never reads `₹`, so amounts with ₹ are often misread (always highlighted);
- monospace typewriter layouts split columns wrongly (values left empty and highlighted);
- OCR jobs live in memory, so a server restart loses a running job.

## 401 / 403 / 404 choices, and where each check lives

| Status | When | Where |
|---|---|---|
| `401` | No session cookie, bad or expired JWT, logged-out token, or deactivated user | `backend/src/middleware/auth.js` → `requireAuth` (user and roles reloaded from the DB on every request) |
| `403` | Logged in but missing the role (`requireCreator`, `requireApprover`) | `backend/src/middleware/auth.js` |
| `403` | Can see the PO but may not act: not its creator (edit/submit), or deciding **your own PO**, whatever your roles (lead1) | `backend/src/policies/poPolicy.js` → `canEdit`, `canSubmit`, `canDecide` |
| `404` | **A PO you may not see**: another creator's PO, or a draft when you are an approver | `poPolicy.js` → `canView` |
| `409` | Wrong status (approving twice, editing a submitted PO), duplicate PO number, or a lost race | `poPolicy.js` + the conditional updates in `backend/src/repositories/pos.js` |
| `400` / `422` | Bad input or a rejection without a reason / a PO whose checks fail on submit | `backend/src/routes/pos.js` |

**Why 404 and not 403 for other people's POs:** a 403 would confirm that a PO with that id exists. 404 gives away nothing.

**Defence in depth:**
- The rules are checked again **inside the transaction**, under a row lock.
- Approve and reject are a conditional `UPDATE … WHERE id = $1 AND status = 'SUBMITTED'`. When two approvers click at the same moment, exactly one wins and the other gets `409`.
- Postgres triggers refuse illegal status changes, edits to locked POs, and any `UPDATE`/`DELETE`/`TRUNCATE` on `po_history`.
- RLS is on for every table, so Supabase's public API can't reach them.
- The UI hides buttons only for convenience.

## Key decisions and libraries

- **One Render service, no Docker:** Express serves the API and the built React app on the same origin, so there is no CORS and the session cookie works simply. `npm start` runs pending migrations, then the server.
- **Supabase** for Postgres (session pooler, IPv4) and a private Storage bucket. The service-role key is used only on the server.
- **Own login:**
  - bcryptjs (cost 12) for passwords;
  - JWT (`sub` plus a random `jti`) in an **httpOnly, SameSite=Lax, Secure** cookie that lasts 8 h, and nothing in localStorage;
  - logout revokes the token;
  - login is rate limited per IP and per account.
- **Libraries:**
  - backend: Express 5, `pg`, `@supabase/supabase-js`, `multer`, `jsonwebtoken`, `cookie-parser`, `express-rate-limit`, `pdfjs-dist` 5.7;
  - frontend: React 19, React Router, Vite;
  - tests: `node:test`, `supertest`, `embedded-postgres`, Playwright for browser checks;
  - OCR branch only: `tesseract.js` 7 and `@napi-rs/canvas`.
- **No AI model reads the PDFs.** Supplier documents never leave our own server and Supabase, and nothing can invent numbers.
- **Starter template:** only the official Vite React template (`npm create vite`) for the frontend scaffold. The backend started from `npm init`.

## Tests

Everything runs on a **separate throwaway setup** and never touches the real database or bucket:
- `embedded-postgres` on a random port;
- a fake Supabase Storage server;
- the real secrets removed from the environment.

```bash
npm test --prefix backend          # unit tests: checks, parser, policy, all test-pack PDFs field by field (128 pass)
npm run test:api --prefix backend  # API tests with all four users (73 pass)
```

The API tests cover:
- lead1 approving their own PO;
- approving twice, and two approvers deciding at the same moment;
- rejecting without a reason;
- editing a submitted PO;
- duplicate PO numbers;
- a fake PDF and a file over 5 MB;
- another creator's PO, and drafts seen as an approver;
- every allowed and refused status transition.

The browser flows were also checked in real Chromium with Playwright, against the same throwaway setup.

## Run locally

Requirements: Node 22+, a Supabase project (or any Postgres plus a Supabase Storage bucket).

```bash
git clone <repo-url> && cd mCaffeine_FDE
cp backend/.env.example backend/.env        # fill in DATABASE_URL, SUPABASE_*, JWT_SECRET, SEED_PASSWORD_*
npm ci --prefix backend && npm ci --prefix frontend
npm run migrate --prefix backend             # create the tables
npm run seed:users --prefix backend          # create the four test users
npm run dev --prefix backend                 # API on http://localhost:4000
npm run dev --prefix frontend                # app on http://localhost:5173 (proxies /api to :4000)
```

Create the Supabase bucket `po-pdfs` with **Public off**, a 5 MB limit and `application/pdf` only.

**Secrets:** only in env vars (the Render dashboard, or a local `.env`, which is git-ignored). `backend/.env.example` lists the names only, and no key or password is in the code or the git history.

**Deploy:** `render.yaml` (a Blueprint) describes the service. Its health check path is `/health`.

## Health, errors and logs

- `GET /health` returns `200 {"status":"ok","database":"ok"}` only when the database answers. Otherwise it returns `503 {"database":"unreachable"}` and logs an error. Render uses it as its health check.
- Users never see a stack trace: the error handler returns a plain message. 5xx errors are logged with the stack; 4xx are logged as warnings.
- Logs are one JSON line per event (`time`, `level`, `message`, request details).

**"The Approve button is failing and 12 POs must be cleared by noon":**
1. Open `/health`. A `503` means the database is the problem (for example, Supabase paused it); resume the project.
2. In Render's logs, search for `"PO approved"` and `"Request failed"` around the failing clicks. The logged status and message tell you which case it is:
   - `403` "can't approve a PO you created": the approver created those POs;
   - `409`: the PO is no longer SUBMITTED;
   - `401`: the session expired;
   - `500` with a stack trace: a real bug or a config problem.
3. Check the Render env vars (`DATABASE_URL`, `JWT_SECRET`, `SUPABASE_*`) and the last deploy. Roll back if the failures started with a deploy.

## Known limitations and next steps

**Limitations:**
- Scanned POs are read only in the `feature/ocr` branch. On the live site the creator types them in.
- Render free plan: it sleeps when idle and has 512 MB of RAM. Supabase free projects pause after about a week without activity; to resume, open the Supabase dashboard and click **Restore project**.
- Live updates use polling (every 10–15 s), not websockets. That is enough for a small team.
- PDF reading assumes day-month-year dates and Indian or Western digit grouping. Very unusual layouts may leave fields empty, but never wrong without a highlight.
- No email notifications, no admin screen for users or roles (users come from the seed script), no PO search.

**What I would do next:**
- Move OCR to a background worker with more memory, so it doesn't share the web server's 512 MB, and train or choose a model that knows `₹`.
- Email the approver on submit, and add search and filters on the lists.
- Add an admin page for users and roles, and an export of the history for audit.

## AI transcript

The project was built with Claude Code (Claude Opus). The full, unedited session export is in [`/ai-session/`](ai-session/). Share link: `<share link>`. `<Add one line here if more than one session was used, and why (for example, the context limit).>`
a file named "2026-12-26-021405-i-have-attached-the-problem-statement-homeashut" has also been added, in the folder ai-sessions to the repo containing the ai session i had while developing the product.
