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
