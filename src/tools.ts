import type { z } from "zod";
import { getAccessibleStudents, getCaller, requireStudentAccess } from "./auth";
import { getData, getNow, normalizeId } from "./data";
import { isToolName, toolArgSchemas, toolRequestSchema, TOOL_NAMES } from "./schemas";
import type { ToolArgs, ToolName } from "./schemas";
import { ToolError } from "./types";
import type { Caller, FAQ, Goal, Milestone, ProgressLog, Session, Student } from "./types";

type ToolHandlers = {
  [N in ToolName]?: (caller: Caller, args: ToolArgs<N>) => unknown;
};

// ---- Projections: every response field is listed explicitly, so private fields never leak ----

function toStudentView(student: Student) {
  return {
    student_id: student.student_id,
    name: student.name.trim(),
    grade: student.grade,
    coach_id: student.coach_id,
    status: student.status,
  };
}

function toMilestoneView(milestone: Milestone) {
  return {
    milestone_id: milestone.milestone_id,
    title: milestone.title,
    status: milestone.status,
    due_date: milestone.due_date,
  };
}

function toGoalView(goal: Goal) {
  return {
    goal_id: goal.goal_id,
    title: goal.title,
    milestones: goal.milestones.map(toMilestoneView),
  };
}

// internal_note and mentor_id are deliberately absent.
function toSessionView(session: Session) {
  const summary = session.summary_for_family?.trim();
  return {
    session_id: session.session_id,
    student_id: normalizeId(session.student_id),
    type: session.type,
    mentor_name: session.mentor_name,
    start: formatBusinessTime(Date.parse(session.start)),
    duration_min: session.duration_min,
    status: session.status,
    summary: summary ? summary : null,
  };
}

function toProgressView(log: ProgressLog, date: string) {
  return {
    log_id: log.log_id,
    student_id: normalizeId(log.student_id),
    date,
    text: log.text,
  };
}

function toFaqView(faq: FAQ) {
  return {
    faq_id: faq.faq_id,
    question: faq.question,
    answer: faq.answer,
    updated_at: faq.updated_at,
  };
}

// ---- Time and date helpers ----

// Times are shown in the offset of meta.now (+05:30), so "Z" timestamps are not misread.
function businessOffsetMinutes(): number {
  const match = /([+-])(\d{2}):(\d{2})$/.exec(getData().meta.now);
  if (!match) {
    return 0;
  }
  const minutes = Number(match[2] ?? "0") * 60 + Number(match[3] ?? "0");
  return match[1] === "-" ? -minutes : minutes;
}

function formatBusinessTime(epochMs: number): string {
  const offset = businessOffsetMinutes();
  const local = new Date(epochMs + offset * 60_000).toISOString().slice(0, 19);
  const sign = offset < 0 ? "-" : "+";
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0");
  const minutes = String(Math.abs(offset) % 60).padStart(2, "0");
  return `${local}${sign}${hours}:${minutes}`;
}

// Accepts YYYY-MM-DD and DD/MM/YYYY; returns YYYY-MM-DD, or null for anything else or an impossible date.
export function parseLogDate(raw: string): string | null {
  const value = raw.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const dmy = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value);
  let year: number;
  let month: number;
  let day: number;
  if (iso) {
    [year, month, day] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  } else if (dmy) {
    [day, month, year] = [Number(dmy[1]), Number(dmy[2]), Number(dmy[3])];
  } else {
    return null;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return date.toISOString().slice(0, 10);
}

// ---- Session helpers ----

// sessions.json repeats S057; the first copy of each session_id wins.
function uniqueSessions(sessions: Session[]): Session[] {
  const seen = new Set<string>();
  const unique: Session[] = [];
  for (const session of sessions) {
    if (!seen.has(session.session_id)) {
      seen.add(session.session_id);
      unique.push(session);
    }
  }
  return unique;
}

// Upcoming vs past is decided by start time against meta.now, never by the stored status.
function matchesTimeFilter(startMs: number, status: "upcoming" | "past" | undefined): boolean {
  const nowMs = getNow().getTime();
  if (status === "upcoming") {
    return startMs > nowMs;
  }
  if (status === "past") {
    return startMs <= nowMs;
  }
  return true;
}

// ---- FAQ search ----

const STOP_WORDS = new Set([
  "a", "an", "and", "any", "are", "be", "can", "do", "does", "for", "get", "how", "i", "if", "in", "is",
  "it", "me", "my", "of", "on", "or", "our", "the", "there", "to", "we", "what", "when", "where", "who",
  "why", "will", "with", "you", "your",
]);

// Very light stemming so "sessions", "rescheduling" and "rescheduled" match their base words.
function stem(word: string): string {
  for (const suffix of ["ing", "ed", "es", "s", "e"]) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 4) {
      return word.slice(0, -suffix.length);
    }
  }
  return word;
}

function tokenize(text: string): Set<string> {
  const words = text.toLowerCase().split(/[^a-z0-9]+/);
  const tokens = new Set<string>();
  for (const word of words) {
    if (word && !STOP_WORDS.has(word)) {
      tokens.add(stem(word));
    }
  }
  return tokens;
}

// A query word found in the question counts 3, found only in the answer counts 1.
function scoreFaq(queryTokens: Set<string>, faq: FAQ): number {
  const questionTokens = tokenize(faq.question);
  const answerTokens = tokenize(faq.answer);
  let score = 0;
  for (const token of queryTokens) {
    if (questionTokens.has(token)) {
      score += 3;
    } else if (answerTokens.has(token)) {
      score += 1;
    }
  }
  return score;
}

function canSeeFaq(caller: Caller, faq: FAQ): boolean {
  if (faq.audience === "all") {
    return true;
  }
  return faq.audience === "internal" && caller.role === "coach";
}

const MAX_FAQ_RESULTS = 5;

// ---- Handlers ----

function listStudents(caller: Caller, args: ToolArgs<"list_students">) {
  const queryWords = (args.name ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const students = getAccessibleStudents(caller.id, caller.role)
    .filter((student) => {
      const name = student.name.trim().toLowerCase();
      return queryWords.every((word) => name.includes(word));
    })
    .sort((a, b) => a.student_id.localeCompare(b.student_id));
  return { students: students.map(toStudentView) };
}

function getRoadmap(caller: Caller, args: ToolArgs<"get_roadmap">) {
  const student = requireStudentAccess(caller.id, caller.role, args.student_id);
  const roadmap = getData().roadmaps.find((r) => normalizeId(r.student_id) === student.student_id);
  if (!roadmap) {
    throw new ToolError(
      "not_found",
      `No roadmap has been created for ${student.student_id} yet. Do not describe goals or milestones for this student.`,
    );
  }
  return {
    student_id: student.student_id,
    updated_at: roadmap.updated_at,
    goals: roadmap.goals.map(toGoalView),
  };
}

function listSessions(caller: Caller, args: ToolArgs<"list_sessions">) {
  const student = requireStudentAccess(caller.id, caller.role, args.student_id);
  const sessions = uniqueSessions(getData().sessions)
    .filter((s) => normalizeId(s.student_id) === student.student_id)
    .filter((s) => !Number.isNaN(Date.parse(s.start)))
    .filter((s) => matchesTimeFilter(Date.parse(s.start), args.status))
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || a.session_id.localeCompare(b.session_id));
  return { sessions: sessions.map(toSessionView) };
}

function getProgress(caller: Caller, args: ToolArgs<"get_progress">) {
  const student = requireStudentAccess(caller.id, caller.role, args.student_id);
  const entries: ReturnType<typeof toProgressView>[] = [];
  for (const log of getData().progressLogs) {
    const date = parseLogDate(log.date);
    if (normalizeId(log.student_id) !== student.student_id || date === null) {
      continue;
    }
    if ((args.from && date < args.from) || (args.to && date > args.to)) {
      continue;
    }
    entries.push(toProgressView(log, date));
  }
  entries.sort((a, b) => a.date.localeCompare(b.date) || a.log_id.localeCompare(b.log_id));
  return { entries };
}

function searchFaqs(caller: Caller, args: ToolArgs<"search_faqs">) {
  const queryTokens = tokenize(args.query);
  const results = getData()
    .faqs.filter((faq) => canSeeFaq(caller, faq))
    .map((faq) => ({ faq, score: scoreFaq(queryTokens, faq) }))
    .filter((match) => match.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.faq.updated_at.localeCompare(a.faq.updated_at) ||
        a.faq.faq_id.localeCompare(b.faq.faq_id),
    )
    .slice(0, MAX_FAQ_RESULTS);
  return { results: results.map((match) => toFaqView(match.faq)) };
}

// The three action tools are added in Phase 3 and are reported as not implemented until then.
const handlers: ToolHandlers = {
  list_students: listStudents,
  get_roadmap: getRoadmap,
  list_sessions: listSessions,
  get_progress: getProgress,
  search_faqs: searchFaqs,
};

export type ToolOutcome =
  | { kind: "success"; data: unknown }
  | { kind: "not_implemented"; tool: ToolName };

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const field = issue.path.length > 0 ? issue.path.join(".") : "request";
      return `${field}: ${issue.message}`;
    })
    .join("; ");
}

export function isImplemented(name: ToolName): boolean {
  return handlers[name] !== undefined;
}

// Order matters: unknown tool, malformed envelope, unverified caller, bad args, then the handler.
export function runTool(toolName: string, body: unknown): ToolOutcome {
  if (!isToolName(toolName)) {
    throw new ToolError("not_found", `Unknown tool "${toolName}". Available tools: ${TOOL_NAMES.join(", ")}.`);
  }

  const request = toolRequestSchema.safeParse(body);
  if (!request.success) {
    throw new ToolError("invalid_request", `Invalid request: ${describeIssues(request.error)}`);
  }

  const caller = getCaller(request.data.caller_id, request.data.role);

  const args = toolArgSchemas[toolName].safeParse(request.data.args ?? {});
  if (!args.success) {
    throw new ToolError("invalid_request", `Invalid arguments for ${toolName}: ${describeIssues(args.error)}`);
  }

  // Dynamic dispatch: the handler for toolName always receives args parsed by toolName's schema.
  const handler = handlers[toolName] as ((caller: Caller, args: unknown) => unknown) | undefined;
  if (!handler) {
    return { kind: "not_implemented", tool: toolName };
  }
  return { kind: "success", data: handler(caller, args.data) };
}
