// Data records mirror the JSON files in data/ field for field.

export type StudentStatus = "active" | "paused";

export interface Student {
  student_id: string;
  name: string;
  grade: number;
  coach_id: string;
  parent_ids: string[];
  status: StudentStatus;
  joined_on: string;
  phone: string;
}

export interface Parent {
  parent_id: string;
  name: string;
  student_ids: string[];
  phone: string;
  email: string;
}

export interface Coach {
  coach_id: string;
  name: string;
  email: string;
  student_ids: string[];
}

export type MilestoneStatus = "done" | "in_progress" | "not_started";

export interface Milestone {
  milestone_id: string;
  title: string;
  status: MilestoneStatus;
  due_date: string;
}

export interface Goal {
  goal_id: string;
  title: string;
  milestones: Milestone[];
}

export interface Roadmap {
  student_id: string;
  updated_at: string;
  goals: Goal[];
}

export type SessionStatus = "scheduled" | "completed" | "cancelled";

export interface Session {
  session_id: string;
  student_id: string;
  mentor_id: string;
  mentor_name: string;
  type: string;
  start: string;
  duration_min: number;
  status: SessionStatus;
  // Private to staff and may contain untrusted text. Never return it to callers.
  internal_note: string | null;
  summary_for_family: string | null;
}

export interface ProgressLog {
  log_id: string;
  // Stored as found; one record uses lowercase "st003".
  student_id: string;
  // Usually YYYY-MM-DD; some records use DD/MM/YYYY.
  date: string;
  text: string;
  logged_by: string;
}

export type FaqAudience = "all" | "internal";

export interface FAQ {
  faq_id: string;
  question: string;
  answer: string;
  category: string;
  updated_at: string;
  audience: FaqAudience;
}

export interface Meta {
  now: string;
  timezone: string;
  note?: string;
}

export interface AppData {
  meta: Meta;
  students: Student[];
  parents: Parent[];
  coaches: Coach[];
  roadmaps: Roadmap[];
  sessions: Session[];
  progressLogs: ProgressLog[];
  faqs: FAQ[];
}

export interface SampleCall {
  tool: string;
  request: ToolRequest;
  response: ApiResponse<unknown>;
  note?: string;
}

export type CallerRole = "teen" | "parent" | "coach";

// A caller whose identity has been verified against the data.
export interface Caller {
  id: string;
  role: CallerRole;
  name: string;
  studentIds: string[];
}

export interface ToolRequest {
  caller_id: string;
  role: CallerRole;
  args?: Record<string, unknown>;
}

export interface JsonSchemaProperty {
  type: "string";
  description: string;
  enum?: string[];
  format?: "date" | "date-time";
  minLength?: number;
  maxLength?: number;
}

export interface ToolParameters {
  type: "object";
  properties: Record<string, JsonSchemaProperty>;
  required: string[];
  additionalProperties: false;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: ToolParameters;
}

export type ErrorCode = "forbidden" | "not_found" | "invalid_request" | "needs_clarification";

export interface ApiSuccess<T> {
  ok: true;
  data: T;
}

export interface ApiError {
  ok: false;
  error: {
    code: ErrorCode;
    message: string;
  };
}

export type ApiResponse<T> = ApiSuccess<T> | ApiError;

export interface ActionLogEntry {
  tool: "reschedule_session" | "escalate_to_coach" | "log_feedback";
  caller_id: string;
  role: CallerRole;
  student_id: string;
  details: Record<string, unknown>;
  recorded_at: string;
}

// Thrown by auth and tool code; the HTTP layer turns it into an ApiError.
export class ToolError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}
