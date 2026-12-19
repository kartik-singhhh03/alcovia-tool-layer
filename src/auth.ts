import { getData, normalizeId } from "./data";
import { ToolError } from "./types";
import type { Caller, CallerRole, Student } from "./types";

const UNVERIFIED_CALLER = "The caller could not be verified for this role. Do not retry with a different caller_id or role.";

function studentAccessDenied(studentId: string): ToolError {
  return new ToolError(
    "forbidden",
    `Student ${studentId} is not one of the students this caller can act for. Call list_students to see who is available.`,
  );
}

function sortedIds(ids: string[]): string[] {
  return [...new Set(ids)].sort();
}

function findTeen(callerId: string): Caller | null {
  const student = getData().students.find((s) => s.student_id === callerId);
  if (!student) {
    return null;
  }
  return { id: student.student_id, role: "teen", name: student.name, studentIds: [student.student_id] };
}

// A link counts only if the parent lists the student and the student lists the parent.
function findParent(callerId: string): Caller | null {
  const data = getData();
  const parent = data.parents.find((p) => p.parent_id === callerId);
  if (!parent) {
    return null;
  }
  const linked = data.students
    .filter((s) => parent.student_ids.includes(s.student_id) && s.parent_ids.includes(parent.parent_id))
    .map((s) => s.student_id);
  return { id: parent.parent_id, role: "parent", name: parent.name, studentIds: sortedIds(linked) };
}

// A student counts only if the coach lists them and the student names this coach.
function findCoach(callerId: string): Caller | null {
  const data = getData();
  const coach = data.coaches.find((c) => c.coach_id === callerId);
  if (!coach) {
    return null;
  }
  const assigned = data.students
    .filter((s) => coach.student_ids.includes(s.student_id) && s.coach_id === coach.coach_id)
    .map((s) => s.student_id);
  return { id: coach.coach_id, role: "coach", name: coach.name, studentIds: sortedIds(assigned) };
}

// Caller IDs come from the logged-in app, so they are matched exactly, never normalized.
function findCaller(callerId: string, role: CallerRole): Caller | null {
  if (role === "teen") {
    return findTeen(callerId);
  }
  if (role === "parent") {
    return findParent(callerId);
  }
  if (role === "coach") {
    return findCoach(callerId);
  }
  return null;
}

export function getCaller(callerId: string, role: CallerRole): Caller {
  const caller = findCaller(callerId, role);
  if (!caller) {
    throw new ToolError("forbidden", UNVERIFIED_CALLER);
  }
  return caller;
}

export function getAccessibleStudents(callerId: string, role: CallerRole): Student[] {
  const caller = getCaller(callerId, role);
  return getData().students.filter((s) => caller.studentIds.includes(s.student_id));
}

export function canAccessStudent(callerId: string, role: CallerRole, studentId: string): boolean {
  const caller = findCaller(callerId, role);
  if (!caller) {
    return false;
  }
  return caller.studentIds.includes(normalizeId(studentId));
}

// Unknown and unauthorized student IDs get the same error, so existence is never revealed.
export function requireStudentAccess(callerId: string, role: CallerRole, studentId: string): Student {
  getCaller(callerId, role);
  const id = normalizeId(studentId);
  if (!canAccessStudent(callerId, role, id)) {
    throw studentAccessDenied(id);
  }
  const student = getData().students.find((s) => s.student_id === id);
  if (!student) {
    throw studentAccessDenied(id);
  }
  return student;
}
