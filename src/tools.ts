import type { z } from "zod";
import { getCaller } from "./auth";
import { isToolName, toolArgSchemas, toolRequestSchema, TOOL_NAMES } from "./schemas";
import type { ToolArgs, ToolName } from "./schemas";
import { ToolError } from "./types";
import type { Caller } from "./types";

type ToolHandlers = {
  [N in ToolName]?: (caller: Caller, args: ToolArgs<N>) => unknown;
};

// Handlers are added in Phase 2. A tool without a handler is reported as not implemented.
const handlers: ToolHandlers = {};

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
