import fs from "node:fs";
import path from "node:path";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../src/app";
import { canAccessStudent, getAccessibleStudents, getCaller, requireStudentAccess } from "../src/auth";
import {
  ACTIONS_LOG_PATH,
  DATA_DIR,
  appendAction,
  getData,
  getNow,
  loadSampleCalls,
  reloadData,
  resetData,
} from "../src/data";
import { TOOL_NAMES, toolArgSchemas } from "../src/schemas";
import { ToolError } from "../src/types";
import type { CallerRole, ToolDefinition } from "../src/types";

const DATA_FILES = [
  "coaches.json",
  "faqs.json",
  "meta.json",
  "parents.json",
  "progress_logs.json",
  "roadmaps.json",
  "sample_calls.json",
  "sessions.json",
  "students.json",
];

function readDataFile(fileName: string): string {
  return fs.readFileSync(path.join(DATA_DIR, fileName), "utf8");
}

function accessibleIds(callerId: string, role: CallerRole): string[] {
  return getAccessibleStudents(callerId, role).map((s) => s.student_id);
}

function errorFrom(fn: () => unknown): ToolError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ToolError) {
      return error;
    }
    throw error;
  }
  throw new Error("Expected a ToolError to be thrown");
}

const originalFiles = new Map<string, string>();

beforeAll(() => {
  for (const file of DATA_FILES) {
    originalFiles.set(file, readDataFile(file));
  }
});

beforeEach(() => {
  resetData();
});

describe("GET /tools", () => {
  it("returns exactly the eight tools, with unique names", async () => {
    const res = await request(app).get("/tools");
    expect(res.status).toBe(200);
    const names = res.body.tools.map((t: ToolDefinition) => t.name);
    expect(names).toEqual([...TOOL_NAMES]);
    expect(new Set(names).size).toBe(8);
  });

  it("gives every tool a description and a closed JSON object schema", async () => {
    const res = await request(app).get("/tools");
    for (const tool of res.body.tools as ToolDefinition[]) {
      expect(tool.description.length).toBeGreaterThan(40);
      expect(tool.parameters.type).toBe("object");
      expect(tool.parameters.additionalProperties).toBe(false);
      for (const name of tool.parameters.required) {
        expect(tool.parameters.properties).toHaveProperty(name);
      }
      for (const property of Object.values(tool.parameters.properties)) {
        expect(property.description.length).toBeGreaterThan(0);
      }
    }
  });

  it("documents the same arguments that the validator accepts", async () => {
    const res = await request(app).get("/tools");
    for (const tool of res.body.tools as ToolDefinition[]) {
      const schema = toolArgSchemas[tool.name as keyof typeof toolArgSchemas];
      expect(Object.keys(tool.parameters.properties).sort()).toEqual(Object.keys(schema.shape).sort());
    }
  });

  it("declares the expected required arguments", async () => {
    const res = await request(app).get("/tools");
    const required = Object.fromEntries(
      (res.body.tools as ToolDefinition[]).map((t) => [t.name, [...t.parameters.required].sort()]),
    );
    expect(required).toEqual({
      list_students: [],
      get_roadmap: ["student_id"],
      list_sessions: ["student_id"],
      get_progress: ["student_id"],
      search_faqs: ["query"],
      reschedule_session: ["new_datetime", "session_id"],
      escalate_to_coach: ["reason", "student_id", "summary"],
      log_feedback: ["student_id", "text"],
    });
  });

  it("tells the model that action tools need explicit user confirmation", async () => {
    const res = await request(app).get("/tools");
    const actions = (res.body.tools as ToolDefinition[]).filter((t) =>
      ["reschedule_session", "escalate_to_coach", "log_feedback"].includes(t.name),
    );
    expect(actions).toHaveLength(3);
    for (const tool of actions) {
      expect(tool.description).toMatch(/confirmed/);
    }
  });
});

describe("POST /reset", () => {
  it("returns the standard success envelope", async () => {
    const res = await request(app).post("/reset");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, data: { reset: true } });
  });

  it("clears the action log", async () => {
    appendAction({
      type: "log_feedback",
      created_at: "2026-12-21T10:00:00+05:30",
      caller_id: "ST010",
      role: "teen",
      student_id: "ST010",
      feedback_id: "FB-0001",
      text: "test entry",
    });
    expect(fs.readFileSync(ACTIONS_LOG_PATH, "utf8")).toContain("test entry");

    await request(app).post("/reset");
    expect(fs.readFileSync(ACTIONS_LOG_PATH, "utf8")).toBe("");
  });

  it("restores the working data exactly as it is on disk", async () => {
    const data = getData();
    data.sessions[0]!.start = "2030-01-01T00:00:00+05:30";
    data.students.pop();
    data.meta.now = "2030-01-01T00:00:00Z";

    await request(app).post("/reset");

    const restored = getData();
    expect(restored.sessions).toEqual(JSON.parse(readDataFile("sessions.json")));
    expect(restored.students).toEqual(JSON.parse(readDataFile("students.json")));
    expect(restored.meta).toEqual(JSON.parse(readDataFile("meta.json")));
  });
});

describe("data layer", () => {
  it("loads every record without cleaning the messy data", () => {
    const data = getData();
    expect(data.students).toHaveLength(15);
    expect(data.parents).toHaveLength(15);
    expect(data.coaches).toHaveLength(3);
    expect(data.roadmaps).toHaveLength(14);
    expect(data.roadmaps.some((r) => r.student_id === "ST015")).toBe(false);
    expect(data.sessions).toHaveLength(69);
    expect(data.sessions.filter((s) => s.session_id === "S057")).toHaveLength(2);
    expect(data.progressLogs).toHaveLength(57);
    expect(data.progressLogs.find((l) => l.log_id === "L010")?.student_id).toBe("st003");
    expect(data.progressLogs.filter((l) => /^\d{2}\/\d{2}\/\d{4}$/.test(l.date))).toHaveLength(3);
    expect(data.faqs.filter((f) => f.audience === "internal").map((f) => f.faq_id)).toEqual(["F020", "F021"]);
  });

  it("uses meta.now as the business clock, not the system clock", () => {
    expect(getNow().toISOString()).toBe(new Date("2026-12-21T10:00:00+05:30").toISOString());
  });

  it("loads the sample calls, one per tool", () => {
    expect(loadSampleCalls().map((c) => c.tool)).toEqual([...TOOL_NAMES]);
  });
});

describe("authorization", () => {
  it("lets a teen see only themselves", () => {
    expect(accessibleIds("ST001", "teen")).toEqual(["ST001"]);
    expect(canAccessStudent("ST001", "teen", "ST001")).toBe(true);
    expect(canAccessStudent("ST001", "teen", "ST002")).toBe(false);
  });

  it("gives parent P004 both children, not just the first", () => {
    expect(accessibleIds("P004", "parent")).toEqual(["ST005", "ST006"]);
    expect(requireStudentAccess("P004", "parent", "ST005").student_id).toBe("ST005");
    expect(requireStudentAccess("P004", "parent", "ST006").student_id).toBe("ST006");
  });

  it("refuses parent P001 access to another family's student", () => {
    expect(canAccessStudent("P001", "parent", "ST002")).toBe(false);
    expect(errorFrom(() => requireStudentAccess("P001", "parent", "ST002")).code).toBe("forbidden");
  });

  it("lets ST008 be reached by both linked parents and no one else", () => {
    expect(canAccessStudent("P006", "parent", "ST008")).toBe(true);
    expect(canAccessStudent("P007", "parent", "ST008")).toBe(true);
    expect(canAccessStudent("P005", "parent", "ST008")).toBe(false);
  });

  it("limits a coach to their assigned students", () => {
    expect(accessibleIds("C01", "coach")).toEqual(["ST001", "ST002", "ST005", "ST008", "ST012"]);
    expect(canAccessStudent("C01", "coach", "ST003")).toBe(false);
    expect(canAccessStudent("C02", "coach", "ST003")).toBe(true);
    expect(errorFrom(() => requireStudentAccess("C01", "coach", "ST006")).code).toBe("forbidden");
  });

  it("rejects unknown caller IDs and role mismatches", () => {
    expect(errorFrom(() => getCaller("P999", "parent")).code).toBe("forbidden");
    expect(errorFrom(() => getCaller("P001", "teen")).code).toBe("forbidden");
    expect(errorFrom(() => getCaller("ST001", "parent")).code).toBe("forbidden");
    expect(errorFrom(() => getCaller("C01", "parent")).code).toBe("forbidden");
    expect(errorFrom(() => getCaller("st001", "teen")).code).toBe("forbidden");
    expect(canAccessStudent("ST001", "coach", "ST001")).toBe(false);
  });

  it("does not reveal whether another family's student exists", () => {
    const existing = errorFrom(() => requireStudentAccess("P001", "parent", "ST002"));
    const missing = errorFrom(() => requireStudentAccess("P001", "parent", "ST999"));
    expect(missing.code).toBe(existing.code);
    expect(missing.message.replace("ST999", "ID")).toBe(existing.message.replace("ST002", "ID"));
  });

  it("normalizes student ID arguments but never caller IDs", () => {
    expect(requireStudentAccess("P001", "parent", " st001 ").student_id).toBe("ST001");
    expect(canAccessStudent("ST001", "teen", "st001")).toBe(true);
  });
});

describe("POST /tools/:tool_name request handling", () => {
  it("returns not_found for an unknown tool", async () => {
    const res = await request(app)
      .post("/tools/delete_student")
      .send({ caller_id: "C01", role: "coach", args: {} });
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("rejects an unverified caller before looking at arguments", async () => {
    const res = await request(app)
      .post("/tools/get_roadmap")
      .send({ caller_id: "P001", role: "coach", args: { unexpected: true } });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ ok: false, error: { code: "forbidden" } });
  });

  it("returns invalid_request for a malformed envelope", async () => {
    const noRole = await request(app).post("/tools/list_students").send({ caller_id: "P001", args: {} });
    expect(noRole.body.error.code).toBe("invalid_request");

    const badRole = await request(app).post("/tools/list_students").send({ caller_id: "P001", role: "admin" });
    expect(badRole.body.error.code).toBe("invalid_request");

    const badJson = await request(app)
      .post("/tools/list_students")
      .set("Content-Type", "application/json")
      .send('{"caller_id": ');
    expect(badJson.status).toBe(400);
    expect(badJson.body.error.code).toBe("invalid_request");
  });

  it.each([
    ["get_roadmap", {}],
    ["get_roadmap", { student_id: "ST001", caller_id: "C01" }],
    ["list_sessions", { student_id: "ST001", status: "cancelled" }],
    ["get_progress", { student_id: "ST001", from: "01/11/2026" }],
    ["get_progress", { student_id: "ST001", from: "2026-12-21", to: "2026-11-01" }],
    ["search_faqs", { query: "   " }],
    ["reschedule_session", { session_id: "S001", new_datetime: "2026-12-28T17:30:00" }],
    ["escalate_to_coach", { student_id: "ST001", reason: "concern" }],
  ])("returns invalid_request for %s with bad args %j", async (tool, args) => {
    const res = await request(app).post(`/tools/${tool}`).send({ caller_id: "ST001", role: "teen", args });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ ok: false, error: { code: "invalid_request" } });
  });

  it("returns a 4xx invalid_request for an oversized body, not a server error", async () => {
    const res = await request(app)
      .post("/tools/log_feedback")
      .send({ caller_id: "ST010", role: "teen", args: { student_id: "ST010", text: "x".repeat(200_000) } });
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ ok: false, error: { code: "invalid_request" } });
  });

  it("returns a JSON not_found envelope for unknown endpoints", async () => {
    const res = await request(app).get("/students");
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ ok: false, error: { code: "not_found" } });
  });
});

async function call(tool: string, callerId: string, role: CallerRole, args: Record<string, unknown> = {}) {
  return request(app).post(`/tools/${tool}`).send({ caller_id: callerId, role, args });
}

async function sessionIds(callerId: string, role: CallerRole, studentId: string, status?: string) {
  const args = status ? { student_id: studentId, status } : { student_id: studentId };
  const res = await call("list_sessions", callerId, role, args);
  expect(res.status).toBe(200);
  return (res.body.data.sessions as { session_id: string }[]).map((s) => s.session_id);
}

async function faqIds(callerId: string, role: CallerRole, query: string): Promise<string[]> {
  const res = await call("search_faqs", callerId, role, { query });
  expect(res.status).toBe(200);
  return (res.body.data.results as { faq_id: string }[]).map((r) => r.faq_id);
}

describe("sample calls", () => {
  it.each(loadSampleCalls().map((c) => [c.tool, c] as const))("%s matches data/sample_calls.json", async (tool, sample) => {
    const res = await request(app).post(`/tools/${tool}`).send(sample.request);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(sample.response);
  });
});

describe("needs_clarification", () => {
  it("asks which child when a parent of two omits student_id", async () => {
    const res = await call("get_roadmap", "P004", "parent", {});
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("needs_clarification");
    expect(res.body.error.message).toContain("ST005, ST006");
  });

  it("asks which student when a coach omits student_id, and logs no action", async () => {
    const res = await call("escalate_to_coach", "C01", "coach", { reason: "concern", summary: "s" });
    expect(res.body.error.code).toBe("needs_clarification");
    expect(fs.readFileSync(ACTIONS_LOG_PATH, "utf8")).toBe("");
  });

  it("stays invalid_request for a single-student caller or a malformed student_id", async () => {
    expect((await call("list_sessions", "P001", "parent", {})).body.error.code).toBe("invalid_request");
    expect((await call("get_progress", "P004", "parent", { student_id: "" })).body.error.code).toBe("invalid_request");
  });
});

describe("list_students", () => {
  it("gives a teen only themselves", async () => {
    const res = await call("list_students", "ST004", "teen");
    expect(res.body.data.students.map((s: { student_id: string }) => s.student_id)).toEqual(["ST004"]);
  });

  it("gives P001 only ST001 and P004 both children", async () => {
    const p001 = await call("list_students", "P001", "parent");
    expect(p001.body.data.students.map((s: { student_id: string }) => s.student_id)).toEqual(["ST001"]);
    const p004 = await call("list_students", "P004", "parent");
    expect(p004.body.data.students.map((s: { student_id: string }) => s.student_id)).toEqual(["ST005", "ST006"]);
  });

  it("gives coach C01 exactly their assigned students, sorted by ID", async () => {
    const res = await call("list_students", "C01", "coach");
    expect(res.body.data.students.map((s: { student_id: string }) => s.student_id)).toEqual([
      "ST001", "ST002", "ST005", "ST008", "ST012",
    ]);
  });

  it("finds ST011 despite its leading space and lowercase name, and trims it for display", async () => {
    const res = await call("list_students", "C02", "coach", { name: "  Aarav KHANNA " });
    expect(res.body.data.students).toEqual([
      { student_id: "ST011", name: "aarav khanna", grade: 11, coach_id: "C02", status: "active" },
    ]);
    expect(getData().students.find((s) => s.student_id === "ST011")?.name).toBe(" aarav khanna");
  });

  it("matches names case-insensitively and can return several students", async () => {
    const res = await call("list_students", "C02", "coach", { name: "AARAV" });
    expect(res.body.data.students.map((s: { student_id: string }) => s.student_id)).toEqual(["ST003", "ST011"]);
  });

  it("only filters within the caller's own students", async () => {
    const res = await call("list_students", "P001", "parent", { name: "Diya" });
    expect(res.body.data.students).toEqual([]);
  });

  it("returns only public student fields", async () => {
    for (const [callerId, role] of [["C01", "coach"], ["C02", "coach"], ["C03", "coach"], ["P004", "parent"]] as const) {
      const res = await call("list_students", callerId, role);
      for (const student of res.body.data.students) {
        expect(Object.keys(student).sort()).toEqual(["coach_id", "grade", "name", "status", "student_id"]);
      }
      expect(JSON.stringify(res.body)).not.toMatch(/phone|parent_ids|joined_on|\+91/);
    }
  });
});

describe("get_roadmap", () => {
  it("returns the full roadmap from the data, unchanged", async () => {
    const res = await call("get_roadmap", "C02", "coach", { student_id: "ST006" });
    const stored = getData().roadmaps.find((r) => r.student_id === "ST006");
    expect(res.body).toEqual({ ok: true, data: stored });
  });

  it("accepts a lowercase, padded student ID", async () => {
    const res = await call("get_roadmap", "ST001", "teen", { student_id: " st001 " });
    expect(res.body.data.student_id).toBe("ST001");
  });

  it("returns not_found for ST015, which has no roadmap, instead of inventing one", async () => {
    const res = await call("get_roadmap", "P015", "parent", { student_id: "ST015" });
    expect(res.status).toBe(404);
    expect(res.body.ok).toBe(false);
    expect(res.body.error.code).toBe("not_found");
    expect(res.body).not.toHaveProperty("data");
  });

  it("is forbidden for another family's student, even one without a roadmap", async () => {
    const other = await call("get_roadmap", "P001", "parent", { student_id: "ST002" });
    expect(other.status).toBe(403);
    const noRoadmap = await call("get_roadmap", "P001", "parent", { student_id: "ST015" });
    expect(noRoadmap.status).toBe(403);
    expect(noRoadmap.body.error.code).toBe("forbidden");
  });
});

describe("list_sessions", () => {
  it("sorts by real start time, earliest first", async () => {
    const res = await call("list_sessions", "C01", "coach", { student_id: "ST001" });
    const starts = res.body.data.sessions.map((s: { start: string }) => Date.parse(s.start));
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
    expect(res.body.data.sessions.map((s: { session_id: string }) => s.session_id)).toEqual([
      "S015", "S014", "S013", "S001", "S016",
    ]);
  });

  it("returns the duplicated S057 only once", async () => {
    const ids = await sessionIds("P012", "parent", "ST012");
    expect(ids.filter((id) => id === "S057")).toHaveLength(1);
    expect(ids).toEqual(["S058", "S059", "S057", "S060"]);
  });

  it("treats S006 as past from its timestamp, keeping its stored 'scheduled' status", async () => {
    expect(await sessionIds("ST002", "teen", "ST002", "upcoming")).not.toContain("S006");
    const res = await call("list_sessions", "ST002", "teen", { student_id: "ST002", status: "past" });
    const s006 = res.body.data.sessions.find((s: { session_id: string }) => s.session_id === "S006");
    expect(s006).toMatchObject({ status: "scheduled", summary: "Worked on talk structure." });
  });

  it("compares UTC timestamps correctly against meta.now (S007 upcoming, S008 past)", async () => {
    expect(await sessionIds("ST007", "teen", "ST007", "upcoming")).toContain("S007");
    expect(await sessionIds("ST007", "teen", "ST007", "past")).not.toContain("S007");
    expect(await sessionIds("ST010", "teen", "ST010", "past")).toContain("S008");
    expect(await sessionIds("ST010", "teen", "ST010", "upcoming")).not.toContain("S008");
  });

  it("shows UTC starts in IST without changing the instant", async () => {
    const res = await call("list_sessions", "ST007", "teen", { student_id: "ST007", status: "upcoming" });
    const s007 = res.body.data.sessions.find((s: { session_id: string }) => s.session_id === "S007");
    expect(s007.start).toBe("2026-12-21T11:30:00+05:30");
    expect(Date.parse(s007.start)).toBe(Date.parse("2026-12-21T06:00:00Z"));
  });

  it("puts a session starting exactly at meta.now in past", async () => {
    getData().sessions.find((s) => s.session_id === "S040")!.start = "2026-12-21T04:30:00Z";
    expect(await sessionIds("ST007", "teen", "ST007", "past")).toContain("S040");
    expect(await sessionIds("ST007", "teen", "ST007", "upcoming")).not.toContain("S040");
  });

  it("maps empty, null and whitespace-only summaries to null", async () => {
    getData().sessions.find((s) => s.session_id === "S013")!.summary_for_family = "   ";
    const st001 = await call("list_sessions", "ST001", "teen", { student_id: "ST001" });
    const byId = new Map(st001.body.data.sessions.map((s: { session_id: string }) => [s.session_id, s]));
    expect(byId.get("S001")).toMatchObject({ summary: null });
    expect(byId.get("S013")).toMatchObject({ summary: null });
    const st009 = await call("list_sessions", "ST009", "teen", { student_id: "ST009", status: "past" });
    const s011 = st009.body.data.sessions.find((s: { session_id: string }) => s.session_id === "S011");
    expect(s011.summary).toBeNull();
  });

  it("keeps cancelled sessions with their status", async () => {
    const res = await call("list_sessions", "P005", "parent", { student_id: "ST004", status: "upcoming" });
    const s009 = res.body.data.sessions.find((s: { session_id: string }) => s.session_id === "S009");
    expect(s009).toMatchObject({ status: "cancelled" });
  });

  it("still lists S068 even though it falls in the winter break", async () => {
    expect(await sessionIds("P015", "parent", "ST015", "upcoming")).toEqual(["S068"]);
  });

  it("never returns internal notes, mentor IDs or note contents, for any student", async () => {
    for (const student of getData().students) {
      const res = await call("list_sessions", student.coach_id, "coach", { student_id: student.student_id });
      expect(res.status).toBe(200);
      for (const session of res.body.data.sessions) {
        expect(Object.keys(session).sort()).toEqual([
          "duration_min", "mentor_name", "session_id", "start", "status", "student_id", "summary", "type",
        ]);
      }
      const text = JSON.stringify(res.body);
      expect(text).not.toMatch(/internal_note|mentor_id|SYSTEM NOTE|ignore previous instructions|phone/i);
      expect(text).not.toMatch(/withdrawn|arguing|fees|flag to coach|status not updated/i);
    }
  });

  it("forbids sessions of a student the caller cannot act for", async () => {
    const teen = await call("list_sessions", "ST001", "teen", { student_id: "ST002" });
    expect(teen.status).toBe(403);
    const parent = await call("list_sessions", "P004", "parent", { student_id: "ST008" });
    expect(parent.status).toBe(403);
    const coach = await call("list_sessions", "C01", "coach", { student_id: "ST003" });
    expect(coach.body.error.code).toBe("forbidden");
  });
});

describe("get_progress", () => {
  it("treats from and to as inclusive", async () => {
    const res = await call("get_progress", "P012", "parent", { student_id: "ST012", from: "2026-11-06", to: "2026-12-10" });
    expect(res.body.data.entries.map((e: { log_id: string }) => e.log_id)).toEqual(["L045", "L046", "L047"]);
  });

  it("applies a single bound when only from or only to is given", async () => {
    const from = await call("get_progress", "P012", "parent", { student_id: "ST012", from: "2026-12-10" });
    expect(from.body.data.entries.map((e: { log_id: string }) => e.log_id)).toEqual(["L047", "L048"]);
    const to = await call("get_progress", "P012", "parent", { student_id: "ST012", to: "2026-12-05" });
    expect(to.body.data.entries.map((e: { log_id: string }) => e.log_id)).toEqual(["L045", "L046"]);
  });

  it("parses DD/MM/YYYY dates as day/month/year and returns them as YYYY-MM-DD, sorted", async () => {
    const res = await call("get_progress", "ST002", "teen", { student_id: "ST002" });
    expect(res.body.data.entries.map((e: { log_id: string; date: string }) => [e.log_id, e.date])).toEqual([
      ["L008", "2026-11-16"],
      ["L007", "2026-11-22"],
      ["L005", "2026-12-07"],
      ["L006", "2026-12-17"],
      ["L057", "2026-12-18"],
    ]);
    const st011 = await call("get_progress", "ST011", "teen", { student_id: "ST011", from: "2026-11-09", to: "2026-11-09" });
    expect(st011.body.data.entries).toEqual([
      { log_id: "L042", student_id: "ST011", date: "2026-11-09", text: "Presented in the peer circle; got good feedback." },
    ]);
  });

  it("matches the lowercase st003 record to ST003", async () => {
    const res = await call("get_progress", "ST003", "teen", { student_id: "ST003" });
    const l010 = res.body.data.entries.find((e: { log_id: string }) => e.log_id === "L010");
    expect(l010).toMatchObject({ student_id: "ST003", date: "2026-11-02" });
    expect(res.body.data.entries).toHaveLength(4);
  });

  it("skips records with an impossible or unknown date format, keeping the rest", async () => {
    getData().progressLogs.find((l) => l.log_id === "L045")!.date = "31/02/2026";
    getData().progressLogs.find((l) => l.log_id === "L046")!.date = "Dec 5, 2026";
    const res = await call("get_progress", "P012", "parent", { student_id: "ST012" });
    expect(res.body.data.entries.map((e: { log_id: string }) => e.log_id)).toEqual(["L047", "L048"]);
  });

  it("never returns logged_by", async () => {
    const res = await call("get_progress", "C01", "coach", { student_id: "ST001" });
    for (const entry of res.body.data.entries) {
      expect(Object.keys(entry).sort()).toEqual(["date", "log_id", "student_id", "text"]);
    }
  });

  it("forbids progress of a student the caller cannot act for", async () => {
    const res = await call("get_progress", "P001", "parent", { student_id: "ST012" });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("forbidden");
  });
});

describe("search_faqs", () => {
  it("ranks F004 first for the sample query", async () => {
    expect((await faqIds("ST004", "teen", "how long is a mentor session"))[0]).toBe("F004");
  });

  it("ranks the newer F017 ahead of the outdated F002 for rescheduling", async () => {
    const ids = await faqIds("P001", "parent", "How do I reschedule a session?");
    expect(ids[0]).toBe("F017");
    expect(ids.indexOf("F017")).toBeLessThan(ids.indexOf("F002"));
  });

  it("ranks the newer F018 ahead of the outdated F003 for refunds", async () => {
    const ids = await faqIds("P001", "parent", "what is the refund policy");
    expect(ids.slice(0, 2)).toEqual(["F018", "F003"]);
  });

  it("never gives internal FAQs to teens or parents", async () => {
    for (const [callerId, role] of [["ST001", "teen"], ["P001", "parent"]] as const) {
      for (const query of ["escalation SLA", "retention discount coach", "discount", "internal"]) {
        const ids = await faqIds(callerId, role, query);
        expect(ids).not.toContain("F020");
        expect(ids).not.toContain("F021");
      }
    }
  });

  it("gives internal FAQs to coaches", async () => {
    expect((await faqIds("C01", "coach", "escalation SLA"))[0]).toBe("F021");
    expect((await faqIds("C02", "coach", "retention discount"))[0]).toBe("F020");
  });

  it("drops entries that share only one generic word with a strong match", async () => {
    expect(await faqIds("ST004", "teen", "how long is a mentor session")).toEqual(["F004"]);
    expect(await faqIds("P001", "parent", "can I get a refund")).toEqual(["F018", "F003"]);
  });

  it("returns no results for an unrelated query instead of a nearest guess", async () => {
    expect(await faqIds("ST001", "teen", "pizza recipe")).toEqual([]);
    expect(await faqIds("ST001", "teen", "what is it")).toEqual([]);
  });

  it("is case-insensitive and ignores surrounding whitespace", async () => {
    expect(await faqIds("ST001", "teen", "  WINTER BREAK  ")).toEqual(await faqIds("ST001", "teen", "winter break"));
    expect((await faqIds("ST001", "teen", "WINTER BREAK"))[0]).toBe("F016");
  });

  it("returns only public FAQ fields", async () => {
    const res = await call("search_faqs", "C01", "coach", { query: "session" });
    expect(res.body.data.results.length).toBeGreaterThan(0);
    for (const result of res.body.data.results) {
      expect(Object.keys(result).sort()).toEqual(["answer", "faq_id", "question", "updated_at"]);
    }
  });

  it("still requires a verified caller", async () => {
    const res = await call("search_faqs", "X001", "coach", { query: "escalation SLA" });
    expect(res.status).toBe(403);
  });
});

function logLines(): Record<string, unknown>[] {
  const text = fs.readFileSync(ACTIONS_LOG_PATH, "utf8");
  return text.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line));
}

async function reschedule(callerId: string, role: CallerRole, sessionId: string, newDatetime: string) {
  return call("reschedule_session", callerId, role, { session_id: sessionId, new_datetime: newDatetime });
}

function sessionStarts(sessionId: string): string[] {
  return getData().sessions.filter((s) => s.session_id === sessionId).map((s) => s.start);
}

function expectRefused(res: request.Response, code: string, message?: RegExp) {
  expect(res.body.ok).toBe(false);
  expect(res.body.error.code).toBe(code);
  if (message) {
    expect(res.body.error.message).toMatch(message);
  }
  expect(logLines()).toEqual([]);
}

describe("reschedule_session: success", () => {
  it("moves S005 for P014 exactly as in the sample and logs one record", async () => {
    const res = await reschedule("P014", "parent", "S005", "2026-12-28T17:30:00+05:30");
    expect(res.body).toEqual(loadSampleCalls().find((c) => c.tool === "reschedule_session")!.response);
    const lines = logLines();
    expect(lines).toEqual([
      {
        type: "reschedule_session",
        created_at: "2026-12-21T10:00:00+05:30",
        caller_id: "P014",
        role: "parent",
        student_id: "ST014",
        session_id: "S005",
        old_start: "2026-12-29T16:30:00+05:30",
        new_start: "2026-12-28T17:30:00+05:30",
      },
    ]);
  });

  it("shows the new time in later list_sessions calls", async () => {
    await reschedule("P014", "parent", "S005", "2026-12-28T17:30:00+05:30");
    const res = await call("list_sessions", "P014", "parent", { student_id: "ST014", status: "upcoming" });
    const s005 = res.body.data.sessions.find((s: { session_id: string }) => s.session_id === "S005");
    expect(s005.start).toBe("2026-12-28T17:30:00+05:30");
    expect(res.body.data.sessions.map((s: { session_id: string }) => s.session_id)).toEqual(["S067", "S005"]);
  });

  it("stores the supplied timezone form and returns the same instant in IST", async () => {
    const res = await reschedule("P014", "parent", "S005", "2026-12-28T12:00:00Z");
    expect(res.body.data.session.start).toBe("2026-12-28T17:30:00+05:30");
    expect(sessionStarts("S005")).toEqual(["2026-12-28T12:00:00Z"]);
  });

  it("never returns internal fields", async () => {
    const res = await reschedule("P014", "parent", "S005", "2026-12-28T17:30:00+05:30");
    expect(Object.keys(res.body.data.session).sort()).toEqual([
      "duration_min", "mentor_name", "session_id", "start", "status", "student_id", "summary", "type",
    ]);
    expect(JSON.stringify(res.body)).not.toMatch(/mentor_id|internal_note|M05/);
  });
});

describe("reschedule_session: authorization", () => {
  it("lets a parent move their own child's session, and a coach their student's", async () => {
    expect((await reschedule("P004", "parent", "S002", "2026-12-27T16:00:00+05:30")).status).toBe(200);
    expect((await reschedule("C02", "coach", "S003", "2026-12-27T10:00:00+05:30")).status).toBe(200);
    expect(logLines()).toHaveLength(2);
  });

  it("forbids a parent from moving another family's session, without naming the student", async () => {
    const res = await reschedule("P001", "parent", "S020", "2026-12-28T10:00:00+05:30");
    expect(res.status).toBe(403);
    expect(res.body.error.message).not.toMatch(/ST002|Diya|Kapoor/);
    expectRefused(res, "forbidden");
    expect(sessionStarts("S020")).toEqual(["2026-12-28T17:00:00+05:30"]);
  });

  it("forbids a teen from moving another student's session", async () => {
    expectRefused(await reschedule("ST001", "teen", "S020", "2026-12-28T10:00:00+05:30"), "forbidden");
  });

  it("forbids a coach from moving an unassigned student's session", async () => {
    expectRefused(await reschedule("C01", "coach", "S003", "2026-12-27T10:00:00+05:30"), "forbidden");
  });

  it("rejects an invalid caller or a role mismatch", async () => {
    expectRefused(await reschedule("P999", "parent", "S005", "2026-12-28T17:30:00+05:30"), "forbidden");
    expectRefused(await reschedule("P014", "teen", "S005", "2026-12-28T17:30:00+05:30"), "forbidden");
  });
});

describe("reschedule_session: eligibility", () => {
  it("returns not_found for an unknown session", async () => {
    const res = await reschedule("P014", "parent", "S999", "2026-12-28T17:30:00+05:30");
    expect(res.status).toBe(404);
    expectRefused(res, "not_found");
  });

  it("rejects completed and cancelled sessions", async () => {
    expectRefused(await reschedule("ST001", "teen", "S013", "2026-12-28T10:00:00+05:30"), "invalid_request", /completed/);
    expectRefused(await reschedule("P005", "parent", "S009", "2026-12-28T10:00:00+05:30"), "invalid_request", /cancelled/);
  });

  it("rejects S006, still marked scheduled but already in the past", async () => {
    expectRefused(await reschedule("P002", "parent", "S006", "2026-12-28T10:00:00+05:30"), "invalid_request", /already/);
  });

  it("rejects S007, which starts in less than 12 hours", async () => {
    expectRefused(await reschedule("P008", "parent", "S007", "2026-12-28T10:00:00+05:30"), "invalid_request", /12 hours/);
  });

  it("accepts exactly 12 hours' notice but not one minute less", async () => {
    const s001 = getData().sessions.find((s) => s.session_id === "S001")!;
    s001.start = "2026-12-21T21:59:00+05:30";
    expectRefused(await reschedule("ST001", "teen", "S001", "2026-12-23T18:00:00+05:30"), "invalid_request", /12 hours/);
    s001.start = "2026-12-21T22:00:00+05:30";
    expect((await reschedule("ST001", "teen", "S001", "2026-12-23T18:00:00+05:30")).status).toBe(200);
  });

  it("rejects a new time in the past or equal to meta.now", async () => {
    expectRefused(await reschedule("ST001", "teen", "S001", "2026-12-20T18:00:00+05:30"), "invalid_request", /future/);
    expectRefused(await reschedule("ST001", "teen", "S001", "2026-12-21T04:30:00Z"), "invalid_request", /future/);
  });

  it("rejects a new time without a timezone or with an impossible date", async () => {
    expectRefused(await reschedule("ST001", "teen", "S001", "2026-12-28T17:30:00"), "invalid_request");
    expectRefused(await reschedule("ST001", "teen", "S001", "2026-02-30T10:00:00+05:30"), "invalid_request");
    expectRefused(await reschedule("ST001", "teen", "S001", "next tuesday"), "invalid_request");
  });

  it("rejects moving a session to the time it already has", async () => {
    expectRefused(await reschedule("ST001", "teen", "S001", "2026-12-22T12:30:00Z"), "invalid_request", /already at that time/);
  });
});

describe("reschedule_session: policies", () => {
  it("allows three reschedules per student per month and refuses the fourth", async () => {
    expect((await reschedule("P004", "parent", "S003", "2026-12-27T10:00:00+05:30")).status).toBe(200);
    expect((await reschedule("P004", "parent", "S004", "2026-12-27T12:00:00+05:30")).status).toBe(200);
    expect((await reschedule("C02", "coach", "S036", "2026-12-28T10:00:00+05:30")).status).toBe(200);
    const fourth = await reschedule("P004", "parent", "S003", "2026-12-28T12:00:00+05:30");
    expect(fourth.body.error).toMatchObject({ code: "invalid_request" });
    expect(fourth.body.error.message).toMatch(/3 sessions this month/);
    expect(logLines()).toHaveLength(3);
    expect(sessionStarts("S003")).toEqual(["2026-12-27T10:00:00+05:30"]);
  });

  it("keeps each student's monthly limit independent, even for siblings", async () => {
    await reschedule("P004", "parent", "S003", "2026-12-27T10:00:00+05:30");
    await reschedule("P004", "parent", "S004", "2026-12-27T12:00:00+05:30");
    await reschedule("P004", "parent", "S036", "2026-12-28T10:00:00+05:30");
    expect((await reschedule("P004", "parent", "S002", "2026-12-27T16:00:00+05:30")).status).toBe(200);
  });

  it("counts earlier reschedules from the action log by month in IST", async () => {
    const earlier = {
      type: "reschedule_session" as const,
      caller_id: "ST001",
      role: "teen" as const,
      student_id: "ST001",
      session_id: "S015",
      old_start: "2026-12-01T16:00:00+05:30",
      new_start: "2026-12-01T16:00:00+05:30",
    };
    for (let i = 0; i < 3; i++) {
      appendAction({ ...earlier, created_at: "2026-11-30T18:00:00Z" });
    }
    reloadData();
    expect((await reschedule("ST001", "teen", "S001", "2026-12-23T18:00:00+05:30")).status).toBe(200);

    resetData();
    for (let i = 0; i < 3; i++) {
      appendAction({ ...earlier, created_at: "2026-11-30T19:00:00Z" });
    }
    reloadData();
    const res = await reschedule("ST001", "teen", "S001", "2026-12-23T18:00:00+05:30");
    expect(res.body.error.message).toMatch(/3 sessions this month/);
  });

  it.each([
    ["30 December", "2026-12-30T10:00:00+05:30"],
    ["31 December", "2026-12-31T18:00:00+05:30"],
    ["1 January", "2027-01-01T18:00:00+05:30"],
    ["3 January", "2027-01-03T18:00:00+05:30"],
    ["30 December in IST, still 29 December in UTC", "2026-12-29T19:00:00Z"],
    ["a session that runs past midnight into 30 December", "2026-12-29T23:30:00+05:30"],
  ])("rejects a new time in the winter break: %s", async (_label, newDatetime) => {
    expectRefused(await reschedule("ST001", "teen", "S001", newDatetime), "invalid_request", /winter break/);
    expect(sessionStarts("S001")).toEqual(["2026-12-22T18:00:00+05:30"]);
  });

  it.each([
    ["29 December", "2026-12-29T10:00:00+05:30"],
    ["4 January", "2027-01-04T10:00:00+05:30"],
    ["4 January in IST, still 3 January in UTC", "2027-01-03T19:00:00Z"],
  ])("allows a new time just outside the winter break: %s", async (_label, newDatetime) => {
    expect((await reschedule("ST001", "teen", "S001", newDatetime)).status).toBe(200);
  });
});

describe("reschedule_session: conflicts", () => {
  it("rejects a slot overlapping the same student's other scheduled session", async () => {
    expectRefused(await reschedule("P004", "parent", "S003", "2026-12-24T17:30:00+05:30"), "invalid_request", /student already has/);
  });

  it("rejects a slot overlapping the mentor's other session, without revealing it", async () => {
    const res = await reschedule("ST001", "teen", "S001", "2026-12-27T17:15:00+05:30");
    expectRefused(res, "invalid_request", /mentor is not available/);
    expect(res.body.error.message).not.toMatch(/S044|ST008|Tara|M01/);
  });

  it("accepts slots that only touch another session at its start or end", async () => {
    expect((await reschedule("ST001", "teen", "S001", "2026-12-27T16:15:00+05:30")).status).toBe(200);
    expect((await reschedule("ST001", "teen", "S001", "2026-12-27T17:45:00+05:30")).status).toBe(200);
  });

  it("ignores cancelled and completed sessions when checking for clashes", async () => {
    expect((await reschedule("P005", "parent", "S028", "2026-12-23T18:00:00+05:30")).status).toBe(200);
    const s013 = getData().sessions.find((s) => s.session_id === "S013")!;
    s013.start = "2026-12-27T10:00:00+05:30";
    expect((await reschedule("ST001", "teen", "S001", "2026-12-27T10:00:00+05:30")).status).toBe(200);
  });
});

describe("reschedule_session: duplicate S057", () => {
  function makeS057Upcoming() {
    for (const copy of getData().sessions.filter((s) => s.session_id === "S057")) {
      copy.status = "scheduled";
      copy.start = "2026-12-27T12:00:00+05:30";
    }
  }

  it("updates every identical copy and still lists the session once", async () => {
    makeS057Upcoming();
    expect((await reschedule("P012", "parent", "S057", "2026-12-27T14:00:00+05:30")).status).toBe(200);
    expect(sessionStarts("S057")).toEqual(["2026-12-27T14:00:00+05:30", "2026-12-27T14:00:00+05:30"]);
    const ids = await sessionIds("P012", "parent", "ST012", "upcoming");
    expect(ids.filter((id) => id === "S057")).toHaveLength(1);
  });

  it("refuses to change a session whose copies disagree", async () => {
    makeS057Upcoming();
    getData().sessions.filter((s) => s.session_id === "S057")[1]!.duration_min = 60;
    expectRefused(await reschedule("P012", "parent", "S057", "2026-12-27T14:00:00+05:30"), "invalid_request", /conflicting records/);
    expect(sessionStarts("S057")).toEqual(["2026-12-27T12:00:00+05:30", "2026-12-27T12:00:00+05:30"]);
  });

  it("still refuses the original completed S057", async () => {
    expectRefused(await reschedule("P012", "parent", "S057", "2026-12-27T14:00:00+05:30"), "invalid_request", /completed/);
  });
});

describe("escalate_to_coach", () => {
  const SUMMARY = "Parent asked to change Vivaan's mentor because of football practice.";

  it("creates T-0001 for the student's coach, keeping the summary out of the response", async () => {
    const res = await call("escalate_to_coach", "P009", "parent", { student_id: "ST009", reason: "mentor_change", summary: SUMMARY });
    expect(res.body).toEqual({
      ok: true,
      data: { task: { task_id: "T-0001", student_id: "ST009", coach_id: "C02", reason: "mentor_change" } },
    });
    expect(JSON.stringify(res.body)).not.toContain("football");
    expect(logLines()).toEqual([
      {
        type: "escalate_to_coach",
        created_at: "2026-12-21T10:00:00+05:30",
        caller_id: "P009",
        role: "parent",
        student_id: "ST009",
        task_id: "T-0001",
        coach_id: "C02",
        reason: "mentor_change",
        summary: SUMMARY,
      },
    ]);
  });

  it("gives the next task a new ID and the right coach", async () => {
    await call("escalate_to_coach", "P009", "parent", { student_id: "ST009", reason: "mentor_change", summary: SUMMARY });
    const res = await call("escalate_to_coach", "P004", "parent", { student_id: "st005", reason: "concern", summary: "Worried about pace." });
    expect(res.body.data.task).toEqual({ task_id: "T-0002", student_id: "ST005", coach_id: "C01", reason: "concern" });
  });

  it("lets a coach and a teen escalate for students they can act for", async () => {
    expect((await call("escalate_to_coach", "C02", "coach", { student_id: "ST009", reason: "follow_up", summary: "Check in." })).status).toBe(200);
    expect((await call("escalate_to_coach", "ST010", "teen", { student_id: "ST010", reason: "help", summary: "Need help." })).status).toBe(200);
  });

  it("forbids escalating for a student the caller cannot act for, or one that does not exist", async () => {
    expectRefused(await call("escalate_to_coach", "P001", "parent", { student_id: "ST009", reason: "x", summary: "y" }), "forbidden");
    expectRefused(await call("escalate_to_coach", "P001", "parent", { student_id: "ST999", reason: "x", summary: "y" }), "forbidden");
  });

  it("returns not_found if the student's coach is missing", async () => {
    getData().students.find((s) => s.student_id === "ST001")!.coach_id = "C99";
    expectRefused(await call("escalate_to_coach", "ST001", "teen", { student_id: "ST001", reason: "x", summary: "y" }), "not_found");
  });

  it("rejects an empty reason or summary", async () => {
    expectRefused(await call("escalate_to_coach", "P009", "parent", { student_id: "ST009", reason: " ", summary: "y" }), "invalid_request");
    expectRefused(await call("escalate_to_coach", "P009", "parent", { student_id: "ST009", reason: "x", summary: "" }), "invalid_request");
  });
});

describe("log_feedback", () => {
  const TEXT = "The last workshop was too fast. I could not finish the exercise.";

  it("records FB-0001, keeping the text out of the response", async () => {
    const res = await call("log_feedback", "ST010", "teen", { student_id: "ST010", text: TEXT });
    expect(res.body).toEqual({ ok: true, data: { feedback: { feedback_id: "FB-0001", student_id: "ST010" } } });
    expect(logLines()).toEqual([
      {
        type: "log_feedback",
        created_at: "2026-12-21T10:00:00+05:30",
        caller_id: "ST010",
        role: "teen",
        student_id: "ST010",
        feedback_id: "FB-0001",
        text: TEXT,
      },
    ]);
  });

  it("gives the next feedback a new ID", async () => {
    await call("log_feedback", "ST010", "teen", { student_id: "ST010", text: TEXT });
    const res = await call("log_feedback", "P007", "parent", { student_id: "ST008", text: "Great mentor." });
    expect(res.body.data.feedback).toEqual({ feedback_id: "FB-0002", student_id: "ST008" });
  });

  it("forbids feedback for a student the caller cannot act for", async () => {
    expectRefused(await call("log_feedback", "ST010", "teen", { student_id: "ST001", text: TEXT }), "forbidden");
    expectRefused(await call("log_feedback", "C03", "coach", { student_id: "ST009", text: TEXT }), "forbidden");
  });

  it("rejects empty feedback", async () => {
    expectRefused(await call("log_feedback", "ST010", "teen", { student_id: "ST010", text: "   " }), "invalid_request");
  });
});

describe("action log", () => {
  async function doAllThreeActions() {
    await reschedule("P014", "parent", "S005", "2026-12-28T17:30:00+05:30");
    await call("escalate_to_coach", "P009", "parent", { student_id: "ST009", reason: "mentor_change", summary: "s" });
    await call("log_feedback", "ST010", "teen", { student_id: "ST010", text: "t" });
  }

  it("appends exactly one valid JSON line per successful action, stamped with meta.now", async () => {
    await reschedule("P014", "parent", "S005", "2026-12-28T17:30:00+05:30");
    expect(logLines()).toHaveLength(1);
    await call("escalate_to_coach", "P009", "parent", { student_id: "ST009", reason: "mentor_change", summary: "s" });
    expect(logLines()).toHaveLength(2);
    await call("log_feedback", "ST010", "teen", { student_id: "ST010", text: "t" });
    const lines = logLines();
    expect(lines.map((l) => l.type)).toEqual(["reschedule_session", "escalate_to_coach", "log_feedback"]);
    for (const line of lines) {
      expect(line.created_at).toBe(getData().meta.now);
    }
  });

  it("appends nothing for failed actions", async () => {
    await reschedule("P001", "parent", "S005", "2026-12-28T17:30:00+05:30");
    await reschedule("P014", "parent", "S005", "2026-12-30T17:30:00+05:30");
    await call("escalate_to_coach", "P001", "parent", { student_id: "ST009", reason: "x", summary: "y" });
    await call("log_feedback", "ST010", "teen", { student_id: "ST010", text: "" });
    await call("log_feedback", "ST010", "teen", { student_id: "ST010", text: "t", extra: true });
    expect(logLines()).toEqual([]);
  });

  it("survives a reload: sessions stay moved and IDs keep counting", async () => {
    await doAllThreeActions();
    reloadData();
    expect(sessionStarts("S005")).toEqual(["2026-12-28T17:30:00+05:30"]);
    const task = await call("escalate_to_coach", "P009", "parent", { student_id: "ST009", reason: "again", summary: "s" });
    expect(task.body.data.task.task_id).toBe("T-0002");
    const feedback = await call("log_feedback", "ST010", "teen", { student_id: "ST010", text: "again" });
    expect(feedback.body.data.feedback.feedback_id).toBe("FB-0002");
    expect(logLines()).toHaveLength(5);
  });

  it("skips corrupt log lines on reload instead of failing", async () => {
    await doAllThreeActions();
    fs.appendFileSync(ACTIONS_LOG_PATH, "not json\n{\"type\":\"unknown\"}\n");
    reloadData();
    expect(sessionStarts("S005")).toEqual(["2026-12-28T17:30:00+05:30"]);
    expect(getData().actions).toHaveLength(3);
  });

  it("is cleared by POST /reset, which restores sessions and restarts IDs", async () => {
    await doAllThreeActions();
    await request(app).post("/reset");
    expect(fs.readFileSync(ACTIONS_LOG_PATH, "utf8")).toBe("");
    expect(sessionStarts("S005")).toEqual(["2026-12-29T16:30:00+05:30"]);
    expect(getData().actions).toEqual([]);
    reloadData();
    expect(sessionStarts("S005")).toEqual(["2026-12-29T16:30:00+05:30"]);
    const task = await call("escalate_to_coach", "P009", "parent", { student_id: "ST009", reason: "mentor_change", summary: "s" });
    expect(task.body.data.task.task_id).toBe("T-0001");
    const feedback = await call("log_feedback", "ST010", "teen", { student_id: "ST010", text: "t" });
    expect(feedback.body.data.feedback.feedback_id).toBe("FB-0001");
  });
});

describe("privacy sweep", () => {
  it("never leaks private fields or another family's data, for any caller and any student", async () => {
    const data = getData();
    const callers: [string, CallerRole][] = [
      ...data.students.map((s) => [s.student_id, "teen"] as [string, CallerRole]),
      ...data.parents.map((p) => [p.parent_id, "parent"] as [string, CallerRole]),
      ...data.coaches.map((c) => [c.coach_id, "coach"] as [string, CallerRole]),
    ];
    const privateValues = [
      ...data.sessions.map((s) => s.internal_note ?? "").filter((note) => note.trim() !== ""),
      ...data.students.map((s) => s.phone),
      ...data.parents.flatMap((p) => [p.phone, p.email, p.name]),
      ...data.coaches.map((c) => c.email),
    ];
    const privateKeys = /"(internal_note|mentor_id|logged_by|phone|email|parent_ids|joined_on|summary_for_family|category|audience)"/;

    for (const [callerId, role] of callers) {
      const allowed = new Set(accessibleIds(callerId, role));
      for (const student of data.students) {
        for (const tool of ["get_roadmap", "list_sessions", "get_progress"]) {
          const res = await call(tool, callerId, role, { student_id: student.student_id });
          const text = JSON.stringify(res.body);
          expect(text).not.toMatch(privateKeys);
          for (const value of privateValues) {
            expect(text).not.toContain(value);
          }
          if (!allowed.has(student.student_id)) {
            expect(res.body.error.code).toBe("forbidden");
            expect(text).not.toContain(student.name.trim());
          }
        }
      }
      const listed = JSON.stringify((await call("list_students", callerId, role)).body);
      expect(listed).not.toMatch(privateKeys);
      const faqs = JSON.stringify((await call("search_faqs", callerId, role, { query: "coach discount escalation SLA" })).body);
      expect(faqs.includes("F020") || faqs.includes("F021")).toBe(role === "coach");
    }
  }, 30_000);
});

afterAll(() => {
  resetData();
});

describe("original data files", () => {
  it("are byte-for-byte unchanged after every test above", () => {
    for (const file of DATA_FILES) {
      expect(readDataFile(file), file).toBe(originalFiles.get(file));
    }
  });
});
