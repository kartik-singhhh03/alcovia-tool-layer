# Alcovia Assistant Tool Layer

A deterministic HTTP tool layer for the Alcovia AI assistant. It exposes eight tools through a Node.js API. It is not a chatbot: no LLM is connected, and there is no database or frontend. Permissions and programme rules are enforced by this backend, never delegated to the model. Brief: [ASSIGNMENT.md](ASSIGNMENT.md).

## Technology

Node.js `^22.12.0 || >=24.0.0` (from `engines`; Vitest 5 requires it). TypeScript 7 (strict), Express 4.22, Zod 4.6. Tests use Vitest 5 and Supertest 7; `tsx` runs the dev server.

## Install and run

```bash
npm ci            # install exact locked dependencies
npm start         # compiles to dist/, then serves http://localhost:3000
PORT=8080 npm start   # other port (PowerShell: $env:PORT=8080; npm start)
npm run dev       # development: run src/ with reload, no build step
npm run build     # type-check and compile only
npm test          # 135 tests; resets state and empties the local actions_log.jsonl
```

## API

- `GET /tools` lists the eight tools with descriptions and JSON Schemas (`additionalProperties: false`).
- `POST /tools/:tool_name` calls a tool. `POST /reset` restores the original data and clears the action log.

```json
{ "caller_id": "P007", "role": "parent", "args": { "student_id": "ST012" } }
```

P007 is ST008's parent, so `get_roadmap` with this body correctly returns `403 {"ok": false, "error": {"code": "forbidden", "message": "..."}}`. Success is `{"ok": true, "data": {...}}`. Error codes map to HTTP statuses: `invalid_request` 400, `forbidden` 403, `not_found` 404, `needs_clarification` 422. `caller_id` and `role` are the identity already authenticated by the app; this service has no login, but it checks that the ID exists under that role.

**Tools:** `list_students` (who the caller can act for, optional name filter), `get_roadmap` (goals and milestones), `list_sessions` (upcoming/past sessions), `get_progress` (dated progress entries, optional range), `search_faqs` (ranked FAQ answers), `reschedule_session`, `escalate_to_coach` (task for the student's coach) and `log_feedback` (record feedback).

## Architecture

`types.ts` defines record, caller and response types. `data.ts` loads `data/` read-only, keeps a working copy, owns the `meta.now` clock, appends to and replays `actions_log.jsonl`, and resets. `auth.ts` is the only place that decides which students a caller can act for. `schemas.ts` holds the tool definitions and matching strict Zod schemas. `tools.ts` validates each call (tool, envelope, caller, args) and holds the eight handlers. `app.ts` has routes and error mapping; `server.ts` only starts the listener.

## Data findings

15 students, 15 parents, 3 coaches. P004 has two children; ST008 has two parents. 14 roadmaps: ST015 has none. 69 session rows, with S057 duplicated exactly. S007 and S008 use UTC (`Z`), the rest `+05:30`. S006 is still `scheduled` though it is in the past. Progress log L010 uses `st003`; L006, L023 and L042 use `DD/MM/YYYY`. ST011's name is `" aarav khanna"`. S010's internal note holds a prompt injection; S012's holds confidential family information. F020 and F021 are internal. F002/F017 and F003/F018 conflict.

## Design decisions

- **Clock and time:** `meta.now` (2026-12-21 10:00 IST) is the only clock. Timestamps are compared as instants, so S006 is past, S007 upcoming and S008 past. Times are returned in IST.
- **Access:** the caller ID must exist under the given role. A teen acts for themselves, a parent for linked children and a coach for assigned students. Both records must agree on the link. Unknown and unauthorized students get the same `forbidden`. If a caller with several students leaves out `student_id`, the tool returns `needs_clarification`.
- **Privacy:** responses are built field by field. Notes, `mentor_id`, phones, emails and `logged_by` are never returned. Internal FAQs are coach-only. Text in the data is never followed as instructions.
- **Messy data:** S057 is returned once. Student and session IDs in `args` are matched case-insensitively. Both date formats are normalized, and impossible dates are skipped. ST015's roadmap is `not_found`, never invented.
- **FAQs:** keyword search with the question weighted above the answer, and ties going to the newest entry. So F017 supersedes F002 and F018 supersedes F003. Weak matches are dropped, and a search with no match returns `[]`.
- **Rescheduling:**
  - Only `scheduled` sessions with at least 12 hours' notice can move.
  - The new time must be in the future and outside 30 Dec to 3 Jan (IST, inclusive).
  - It must not overlap the student's or mentor's other scheduled sessions; touching ends are fine.
  - At most 3 per student per month.
  - An unknown session is `not_found` and another family's is `forbidden`; neither reveals the owner.
- **Actions:** all checks run first. The JSON line is appended to `actions_log.jsonl` before memory changes, so a failed action logs and changes nothing. Successful actions are replayed on restart (moved sessions, `T-`/`FB-` IDs, monthly counts). `POST /reset` clears the log and restores the original data.

## Limitations

JSONL persistence with synchronous writes targets this single-process service; it has no multi-process transactional guarantees. FAQ search is deterministic keyword matching, not semantic ("holiday" does not find the winter break). No LLM is connected, and no email or notification is ever sent. Authentication belongs to the calling app.
