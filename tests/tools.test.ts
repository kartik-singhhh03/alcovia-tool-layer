import fs from "node:fs";
import path from "node:path";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../src/app";
import { canAccessStudent, getAccessibleStudents, getCaller, requireStudentAccess } from "../src/auth";
import { ACTIONS_LOG_PATH, DATA_DIR, appendAction, getData, getNow, loadSampleCalls, resetData } from "../src/data";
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
      tool: "log_feedback",
      caller_id: "ST010",
      role: "teen",
      student_id: "ST010",
      details: { text: "test entry" },
      recorded_at: "2026-12-21T10:00:00+05:30",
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
  const READ_TOOLS = ["list_students", "get_roadmap", "list_sessions", "get_progress"];
  const ACTION_TOOLS = ["reschedule_session", "escalate_to_coach", "log_feedback"];

  it.each(loadSampleCalls().map((c) => [c.tool, c] as const))("%s matches data/sample_calls.json", async (tool, sample) => {
    const res = await request(app).post(`/tools/${tool}`).send(sample.request);
    if (READ_TOOLS.includes(tool)) {
      expect(res.status).toBe(200);
      expect(res.body).toEqual(sample.response);
    } else if (tool === "search_faqs") {
      const expected = sample.response as { ok: true; data: { results: unknown[] } };
      expect(res.status).toBe(200);
      expect(res.body.data.results[0]).toEqual(expected.data.results[0]);
    } else {
      expect(ACTION_TOOLS).toContain(tool);
      expect(res.status).toBe(501);
      expect(res.body.error.message).toMatch(/not implemented/);
    }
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

describe("action tools", () => {
  it.each([
    ["reschedule_session", { session_id: "S005", new_datetime: "2026-12-28T17:30:00+05:30" }, "P014", "parent"],
    ["escalate_to_coach", { student_id: "ST009", reason: "mentor_change", summary: "Needs a new mentor." }, "P009", "parent"],
    ["log_feedback", { student_id: "ST010", text: "Too fast." }, "ST010", "teen"],
  ] as const)("%s is still reported as not implemented and logs nothing", async (tool, args, callerId, role) => {
    const res = await call(tool, callerId, role, args);
    expect(res.status).toBe(501);
    expect(fs.readFileSync(ACTIONS_LOG_PATH, "utf8")).toBe("");
  });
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
