# Alcovia Assistant Tool Layer

A deterministic TypeScript HTTP service that exposes eight tools (students, roadmaps, sessions, progress, FAQs, rescheduling, escalation, feedback) for the Alcovia AI assistant. Every permission and programme rule is enforced in code, so the model calling the tools is never trusted to enforce them. Brief: [ASSIGNMENT.md](ASSIGNMENT.md).

**Stack:** Node.js, TypeScript (strict), Express 4, Zod, Vitest, Supertest. No database, UI or LLM.

## Run

Requires Node.js 22.12+ or 24+ (Vitest 5 needs it).

```bash
npm ci          # or npm install
npm start       # builds, then serves http://localhost:3000 (PORT to override)
npm test        # 135 tests
npm run build   # type-check and compile to dist/
```

## Endpoints

- `GET /tools` lists the tools with descriptions and JSON Schemas for the model.
- `POST /tools/<tool_name>` calls a tool: `{"caller_id": "P004", "role": "parent", "args": {"student_id": "ST005"}}`
- `POST /reset` restores the original data and clears the action log.

Responses are `{"ok": true, "data": ...}` or `{"ok": false, "error": {"code", "message"}}` with `forbidden` (403), `not_found` (404), `invalid_request` (400) or `needs_clarification` (422). `caller_id` and `role` are taken as the identity already authenticated by the app; this service does not authenticate users, but it does check that the ID exists under that role.

## Architecture

- `data.ts` loads `data/` read-only, keeps a working copy, replays `actions_log.jsonl` on start, and resets.
- `auth.ts` is the only place that decides which students a caller can act for.
- `schemas.ts` holds the tool definitions and matching strict Zod schemas.
- `tools.ts` runs the pipeline (tool, envelope, caller, args) and holds the eight handlers, each returning explicit public fields only.
- `app.ts` has the routes and error mapping; `server.ts` only starts the listener.

## What I found in the data

15 students, 15 parents, 3 coaches. P004 has two children, ST008 has two parents. 14 roadmaps: ST015 has none. 69 session rows, with S057 duplicated exactly. S007 and S008 use UTC (`Z`), the rest `+05:30`. S006 is still `scheduled` though it is in the past. Progress log L010 uses `st003`, and L006, L023 and L042 use `DD/MM/YYYY`. ST011's name is `" aarav khanna"`. Session `internal_note`s hold private remarks (S012) and a prompt injection (S010). F020 and F021 are internal. F002/F017 and F003/F018 conflict.

## Decisions and assumptions

- **Time:** `meta.now` (2026-12-21 10:00 IST) is the only clock. Upcoming/past is decided by timestamp, not stored status, so S006 is past. Times are returned in IST.
- **Access:** a teen acts for themselves, a parent for linked children (both records must agree), a coach for assigned students. An unknown student and another family's student get the same `forbidden`. A missing `student_id` from a caller with several students returns `needs_clarification`; the tools never pick a child.
- **Privacy:** responses are built field by field, so notes, mentor IDs, phones, emails and `logged_by` never leave. Internal FAQs are coach-only. Data text is never treated as instructions.
- **Messy data:** S057 is returned once. Student and session IDs in `args` are matched case-insensitively (caller IDs exactly). Both date formats are parsed; impossible dates are skipped. ST015's roadmap is `not_found`, never invented.
- **FAQs:** keyword search over question (weighted) and answer; ties go to the newest entry, so F017 beats F002 and F018 beats F003. Weak matches are dropped; no match returns `[]`.
- **Rescheduling (F016, F017):** only `scheduled` sessions with at least 12 hours' notice; the new time must be in the future, outside 30 Dec to 3 Jan (IST, inclusive), and not overlap the student's or mentor's other scheduled sessions (touching ends are fine). At most 3 per student per calendar month, counted from the log. Duplicate copies of a session move together, or not at all if they disagree.
- **Sessions:** an unknown session ID is `not_found` and another family's session is `forbidden`. This shows that a session ID exists, but never whose it is or any of its details.
- **Actions:** checks run first; the JSON line is written to `actions_log.jsonl` before memory changes, so a failed write is never reported as success. The log is replayed on restart (moved sessions, `T-`/`FB-` IDs, monthly counts) and cleared only by `/reset`. Nothing is sent to anyone.

**Limitations:** JSONL with synchronous writes suits this exercise, not a multi-process service (no transactions or locking). FAQ search has no synonyms ("holiday" does not find the winter break). No model is connected.
