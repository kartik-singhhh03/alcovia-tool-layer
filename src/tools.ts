import type { z } from "zod";
import { canAccessStudent, getAccessibleStudents, getCaller, requireStudentAccess } from "./auth";
import { commitAction, getData, getNow, normalizeId } from "./data";
import { isToolName, toolArgSchemas, toolRequestSchema, TOOL_NAMES } from "./schemas";
import type { ToolArgs, ToolName } from "./schemas";
import { ToolError } from "./types";
import type {
  Caller,
  EscalationAction,
  FAQ,
  FeedbackAction,
  Goal,
  Milestone,
  ProgressLog,
  RescheduleAction,
  Session,
  Student,
} from "./types";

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

// Results must score at least half of the best match, so one shared generic word ("session") is not enough.
function searchFaqs(caller: Caller, args: ToolArgs<"search_faqs">) {
  const queryTokens = tokenize(args.query);
  const scored = getData()
    .faqs.filter((faq) => canSeeFaq(caller, faq))
    .map((faq) => ({ faq, score: scoreFaq(queryTokens, faq) }));
  const bestScore = Math.max(0, ...scored.map((match) => match.score));
  const results = scored
    .filter((match) => match.score > 0 && match.score * 2 >= bestScore)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.faq.updated_at.localeCompare(a.faq.updated_at) ||
        a.faq.faq_id.localeCompare(b.faq.faq_id),
    )
    .slice(0, MAX_FAQ_RESULTS);
  return { results: results.map((match) => toFaqView(match.faq)) };
}

// ---- Action helpers ----

// F017 (newer than F002): at least 12 hours' notice, at most 3 reschedules per student per month.
const MIN_NOTICE_MS = 12 * 60 * 60 * 1000;
const MAX_RESCHEDULES_PER_MONTH = 3;

// YYYY-MM-DD of an instant in the programme timezone (meta.timezone).
function businessDate(epochMs: number): string {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone: getData().meta.timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return format.format(new Date(epochMs));
}

// F016: no sessions from 30 December to 3 January, both inclusive.
function isWinterBreak(epochMs: number): boolean {
  const monthDay = businessDate(epochMs).slice(5);
  return monthDay >= "12-30" || monthDay <= "01-03";
}

function reschedulesThisMonth(studentId: string): number {
  const month = businessDate(getNow().getTime()).slice(0, 7);
  return getData().actions.filter(
    (action) =>
      action.type === "reschedule_session" &&
      action.student_id === studentId &&
      businessDate(Date.parse(action.created_at)).slice(0, 7) === month,
  ).length;
}

// Next ID after the highest one already used, e.g. T-0001, T-0002.
function nextId(prefix: "T" | "FB", usedIds: string[]): string {
  let highest = 0;
  for (const id of usedIds) {
    const match = new RegExp(`^${prefix}-(\\d+)$`).exec(id);
    if (match) {
      highest = Math.max(highest, Number(match[1]));
    }
  }
  return `${prefix}-${String(highest + 1).padStart(4, "0")}`;
}

function refuse(message: string): ToolError {
  return new ToolError("invalid_request", message);
}

function checkSessionCanMove(session: Session): void {
  if (session.status !== "scheduled") {
    throw refuse(`Session ${session.session_id} is ${session.status}; only scheduled sessions can be rescheduled.`);
  }
  const msUntilStart = Date.parse(session.start) - getNow().getTime();
  if (msUntilStart <= 0) {
    throw refuse(`Session ${session.session_id} has already started or taken place, so it cannot be rescheduled.`);
  }
  if (msUntilStart < MIN_NOTICE_MS) {
    throw refuse(
      `Session ${session.session_id} starts in less than 12 hours. Sessions need at least 12 hours' notice to be rescheduled; offer escalate_to_coach instead.`,
    );
  }
}

function checkNewTime(session: Session, newStartMs: number): void {
  if (Number.isNaN(newStartMs) || newStartMs <= getNow().getTime()) {
    throw refuse("new_datetime must be a valid time in the future.");
  }
  if (newStartMs === Date.parse(session.start)) {
    throw refuse(`Session ${session.session_id} is already at that time; nothing was changed.`);
  }
  const lastMinuteMs = newStartMs + session.duration_min * 60_000 - 1;
  if (isWinterBreak(newStartMs) || isWinterBreak(lastMinuteMs)) {
    throw refuse("There are no sessions during the winter break, 30 December to 3 January (IST). Ask the user for a time outside it.");
  }
}

// Other live sessions of the same student or mentor that overlap the new slot. Touching ends do not overlap.
function checkNoConflict(session: Session, newStartMs: number): void {
  const newEndMs = newStartMs + session.duration_min * 60_000;
  for (const other of uniqueSessions(getData().sessions)) {
    if (other.session_id === session.session_id || other.status !== "scheduled") {
      continue;
    }
    const otherStartMs = Date.parse(other.start);
    const otherEndMs = otherStartMs + other.duration_min * 60_000;
    if (!(otherStartMs < newEndMs && newStartMs < otherEndMs)) {
      continue;
    }
    if (normalizeId(other.student_id) === normalizeId(session.student_id)) {
      throw refuse("The student already has another session at that time. Ask the user for a different time.");
    }
    if (other.mentor_id === session.mentor_id) {
      throw refuse("The mentor is not available at that time. Ask the user for a different time.");
    }
  }
}

// ---- Action handlers: every check runs before commitAction, which logs first and then changes state ----

function rescheduleSession(caller: Caller, args: ToolArgs<"reschedule_session">) {
  const sessionId = normalizeId(args.session_id);
  const copies = getData().sessions.filter((s) => s.session_id === sessionId);
  const session = copies[0];
  if (!session) {
    throw new ToolError("not_found", `Session ${sessionId} was not found. Call list_sessions to get valid session IDs.`);
  }
  if (!canAccessStudent(caller.id, caller.role, session.student_id)) {
    throw new ToolError("forbidden", `Session ${sessionId} does not belong to a student this caller can act for.`);
  }
  if (copies.some((copy) => JSON.stringify(copy) !== JSON.stringify(session))) {
    throw refuse(`Session ${sessionId} has conflicting records, so it cannot be changed safely. Use escalate_to_coach instead.`);
  }

  checkSessionCanMove(session);
  const newStartMs = Date.parse(args.new_datetime);
  checkNewTime(session, newStartMs);
  const studentId = normalizeId(session.student_id);
  if (reschedulesThisMonth(studentId) >= MAX_RESCHEDULES_PER_MONTH) {
    throw refuse(`This student has already rescheduled ${MAX_RESCHEDULES_PER_MONTH} sessions this month, the maximum allowed. Offer escalate_to_coach instead.`);
  }
  checkNoConflict(session, newStartMs);

  const entry: RescheduleAction = {
    type: "reschedule_session",
    created_at: getData().meta.now,
    caller_id: caller.id,
    role: caller.role,
    student_id: studentId,
    session_id: sessionId,
    old_start: session.start,
    new_start: args.new_datetime,
  };
  commitAction(entry);
  return { session: toSessionView(session) };
}

function escalateToCoach(caller: Caller, args: ToolArgs<"escalate_to_coach">) {
  const student = requireStudentAccess(caller.id, caller.role, args.student_id);
  const coach = getData().coaches.find((c) => c.coach_id === student.coach_id);
  if (!coach) {
    throw new ToolError("not_found", `No coach is assigned to ${student.student_id}, so the task could not be created.`);
  }
  const usedIds = getData().actions.flatMap((a) => (a.type === "escalate_to_coach" ? [a.task_id] : []));
  const entry: EscalationAction = {
    type: "escalate_to_coach",
    created_at: getData().meta.now,
    caller_id: caller.id,
    role: caller.role,
    student_id: student.student_id,
    task_id: nextId("T", usedIds),
    coach_id: coach.coach_id,
    reason: args.reason,
    summary: args.summary,
  };
  commitAction(entry);
  return {
    task: { task_id: entry.task_id, student_id: entry.student_id, coach_id: entry.coach_id, reason: entry.reason },
  };
}

function logFeedback(caller: Caller, args: ToolArgs<"log_feedback">) {
  const student = requireStudentAccess(caller.id, caller.role, args.student_id);
  const usedIds = getData().actions.flatMap((a) => (a.type === "log_feedback" ? [a.feedback_id] : []));
  const entry: FeedbackAction = {
    type: "log_feedback",
    created_at: getData().meta.now,
    caller_id: caller.id,
    role: caller.role,
    student_id: student.student_id,
    feedback_id: nextId("FB", usedIds),
    text: args.text,
  };
  commitAction(entry);
  return { feedback: { feedback_id: entry.feedback_id, student_id: entry.student_id } };
}

const handlers: ToolHandlers = {
  list_students: listStudents,
  get_roadmap: getRoadmap,
  list_sessions: listSessions,
  get_progress: getProgress,
  search_faqs: searchFaqs,
  reschedule_session: rescheduleSession,
  escalate_to_coach: escalateToCoach,
  log_feedback: logFeedback,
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

  const rawArgs = request.data.args ?? {};
  const args = toolArgSchemas[toolName].safeParse(rawArgs);
  if (!args.success) {
    const missingStudent = args.error.issues.some((issue) => issue.path[0] === "student_id") && rawArgs.student_id === undefined;
    if (missingStudent && caller.studentIds.length > 1) {
      throw new ToolError(
        "needs_clarification",
        `student_id is required and this caller can act for several students (${caller.studentIds.join(", ")}). Ask the user which student they mean; never pick one yourself.`,
      );
    }
    throw new ToolError("invalid_request", `Invalid arguments for ${toolName}: ${describeIssues(args.error)}`);
  }

  // Dynamic dispatch: the handler for toolName always receives args parsed by toolName's schema.
  const handler = handlers[toolName] as ((caller: Caller, args: unknown) => unknown) | undefined;
  if (!handler) {
    return { kind: "not_implemented", tool: toolName };
  }
  return { kind: "success", data: handler(caller, args.data) };
}
