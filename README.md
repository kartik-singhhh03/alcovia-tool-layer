# Alcovia SDE Intern Take-Home: The Tools Behind the Assistant

Take-home assignment for the SDE Intern (AI Agents & Internal Systems) role at Alcovia.
[ASSIGNMENT.md](ASSIGNMENT.md) is the brief; `data/` is the dataset, used as-is and never modified.

This is a deterministic HTTP tool layer for an AI assistant, not a chatbot. It has no LLM, database or UI.

> **Status: Phase 1 (foundation).** Definitions, data loading, authorization and request validation are done.
> Tool handlers return `501` until Phase 2. Data findings and design decisions are completed in Phase 3.

## Run it

Requires Node.js 20+.

```bash
npm install
npm start        # builds, then serves on http://localhost:3000 (set PORT to change)
```

| Script | Purpose |
|---|---|
| `npm run dev` | Run from source with reload (tsx) |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm test` | Run the Vitest + Supertest suite |

## Tech stack

Node.js, TypeScript (strict), Express 4, Zod 4, Vitest + Supertest.

## Architecture

| File | Responsibility |
|---|---|
| `src/types.ts` | Interfaces for the data records, the caller, tool definitions and response envelopes |
| `src/data.ts` | Loads and checks the JSON files, keeps a private original plus a working copy, the `meta.now` clock, reset, and the action log |
| `src/auth.ts` | **The only place permissions are decided**: verifies the caller and which students they can act for |
| `src/schemas.ts` | The eight tool definitions served by `GET /tools`, plus strict Zod schemas that validate arguments |
| `src/tools.ts` | Request pipeline: unknown tool → envelope → caller verification → arguments → handler |
| `src/app.ts` | Express routes, the response envelope, error-to-HTTP mapping |
| `src/server.ts` | Starts the listener (kept separate so tests import the app without a port) |

Endpoints: `GET /tools`, `POST /tools/<tool_name>`, `POST /reset`.
Errors use `forbidden` (403), `not_found` (404), `invalid_request` (400) and `needs_clarification` (422).

## Decisions so far

- **Time:** `meta.now` (2026-12-21 10:00 IST) is the only clock for business logic; the system clock is never used.
- **Identity:** `caller_id` must exist under the given `role`, matched exactly. A parent or coach link counts only when both sides of the data agree.
- **No existence leaks:** an unknown student and another family's student get the same `forbidden` error.
- **Student IDs in arguments** are trimmed and uppercased before matching, because the data itself is inconsistent (`st003`).
- **Reset** restores the in-memory data from a snapshot taken at startup and truncates `actions_log.jsonl` (kept outside `data/`, git-ignored). Restarting the server does not clear the log.

## Data findings and assumptions

_To be completed in Phase 3._
