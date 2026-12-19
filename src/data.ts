import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { roleSchema } from "./schemas";
import type { ActionLogEntry, AppData, Meta, SampleCall } from "./types";

const PROJECT_ROOT = path.resolve(__dirname, "..");
export const DATA_DIR = path.join(PROJECT_ROOT, "data");
export const ACTIONS_LOG_PATH = path.join(PROJECT_ROOT, "actions_log.jsonl");

function readJsonFile(fileName: string): unknown {
  const filePath = path.join(DATA_DIR, fileName);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Data file is missing: data/${fileName}`);
  }
  const text = fs.readFileSync(filePath, "utf8");
  try {
    return JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Data file is not valid JSON: data/${fileName} (${reason})`);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Checks the outer shape only: an array of objects that each carry a string ID.
function readRecords<T>(fileName: string, idField: string): T[] {
  const value = readJsonFile(fileName);
  if (!Array.isArray(value)) {
    throw new Error(`Data file must contain a JSON array: data/${fileName}`);
  }
  for (const [index, record] of value.entries()) {
    if (!isObject(record) || typeof record[idField] !== "string") {
      throw new Error(`Record ${index} in data/${fileName} has no string "${idField}"`);
    }
  }
  return value as T[];
}

function readMeta(): Meta {
  const value = readJsonFile("meta.json");
  if (!isObject(value) || typeof value.now !== "string" || typeof value.timezone !== "string") {
    throw new Error('data/meta.json must contain string fields "now" and "timezone"');
  }
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(value.now) || Number.isNaN(Date.parse(value.now))) {
    throw new Error(`data/meta.json "now" must be an ISO datetime with a timezone: ${value.now}`);
  }
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: value.timezone });
  } catch {
    throw new Error(`data/meta.json "timezone" is not a known IANA timezone: ${value.timezone}`);
  }
  return value as unknown as Meta;
}

function loadOriginalData(): AppData {
  return {
    meta: readMeta(),
    students: readRecords("students.json", "student_id"),
    parents: readRecords("parents.json", "parent_id"),
    coaches: readRecords("coaches.json", "coach_id"),
    roadmaps: readRecords("roadmaps.json", "student_id"),
    sessions: readRecords("sessions.json", "session_id"),
    progressLogs: readRecords("progress_logs.json", "log_id"),
    faqs: readRecords("faqs.json", "faq_id"),
    actions: [],
  };
}

// ---- Action log ----

const actionBase = {
  created_at: z.string(),
  caller_id: z.string(),
  role: roleSchema,
  student_id: z.string(),
};

const actionEntrySchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("reschedule_session"),
    ...actionBase,
    session_id: z.string(),
    old_start: z.string(),
    new_start: z.string(),
  }),
  z.object({
    type: z.literal("escalate_to_coach"),
    ...actionBase,
    task_id: z.string(),
    coach_id: z.string(),
    reason: z.string(),
    summary: z.string(),
  }),
  z.object({
    type: z.literal("log_feedback"),
    ...actionBase,
    feedback_id: z.string(),
    text: z.string(),
  }),
]) satisfies z.ZodType<ActionLogEntry>;

// The only place where a successful action changes in-memory state, live or replayed.
function applyAction(data: AppData, entry: ActionLogEntry): void {
  if (entry.type === "reschedule_session") {
    for (const session of data.sessions) {
      if (session.session_id === entry.session_id) {
        session.start = entry.new_start;
      }
    }
  }
  data.actions.push(entry);
}

function readActionLog(): ActionLogEntry[] {
  if (!fs.existsSync(ACTIONS_LOG_PATH)) {
    return [];
  }
  const entries: ActionLogEntry[] = [];
  const lines = fs.readFileSync(ACTIONS_LOG_PATH, "utf8").split("\n");
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = undefined;
    }
    const entry = actionEntrySchema.safeParse(parsed);
    if (entry.success) {
      entries.push(entry.data);
    } else {
      console.warn(`Skipping invalid line ${index + 1} in actions_log.jsonl`);
    }
  }
  return entries;
}

// Original data plus every action already recorded, so a restart keeps earlier changes.
function buildWorkingData(): AppData {
  const data = structuredClone(originalData);
  for (const entry of readActionLog()) {
    applyAction(data, entry);
  }
  return data;
}

// Never handed out, so it always holds the data exactly as read from disk.
const originalData: AppData = loadOriginalData();
let workingData: AppData = buildWorkingData();

export function getData(): AppData {
  return workingData;
}

// Rebuilds state from the data files and the action log, as a server restart would.
export function reloadData(): void {
  workingData = buildWorkingData();
}

// The business clock. Always use this instead of the system clock.
export function getNow(): Date {
  return new Date(workingData.meta.now);
}

// IDs in the data are uppercase ("ST003"), but some inputs and one record are not.
export function normalizeId(id: string): string {
  return id.trim().toUpperCase();
}

export function loadSampleCalls(): SampleCall[] {
  return readRecords("sample_calls.json", "tool");
}

export function appendAction(entry: ActionLogEntry): void {
  fs.appendFileSync(ACTIONS_LOG_PATH, JSON.stringify(entry) + "\n", "utf8");
}

// Writes to disk first: if the write throws, memory is untouched and the action is not reported as done.
export function commitAction(entry: ActionLogEntry): void {
  appendAction(entry);
  applyAction(workingData, entry);
}

export function resetData(): void {
  workingData = structuredClone(originalData);
  fs.writeFileSync(ACTIONS_LOG_PATH, "", "utf8");
}
