import fs from "node:fs";
import path from "node:path";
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
  };
}

// Never handed out, so it always holds the data exactly as read from disk.
const originalData: AppData = loadOriginalData();
let workingData: AppData = structuredClone(originalData);

export function getData(): AppData {
  return workingData;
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

export function resetData(): void {
  workingData = structuredClone(originalData);
  fs.writeFileSync(ACTIONS_LOG_PATH, "", "utf8");
}
