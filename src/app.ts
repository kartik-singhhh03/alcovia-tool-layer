import express from "express";
import type { NextFunction, Request, Response } from "express";
import { resetData } from "./data";
import { toolDefinitions } from "./schemas";
import { runTool } from "./tools";
import { ToolError } from "./types";
import type { ApiError, ApiSuccess, ErrorCode } from "./types";

const HTTP_STATUS: Record<ErrorCode, number> = {
  invalid_request: 400,
  forbidden: 403,
  not_found: 404,
  needs_clarification: 422,
};

function sendError(res: Response, code: ErrorCode, message: string, status = HTTP_STATUS[code]): void {
  const body: ApiError = { ok: false, error: { code, message } };
  res.status(status).json(body);
}

function sendSuccess(res: Response, data: unknown): void {
  const body: ApiSuccess<unknown> = { ok: true, data };
  res.status(200).json(body);
}

function listTools(_req: Request, res: Response): void {
  res.json({ tools: toolDefinitions });
}

function reset(_req: Request, res: Response): void {
  resetData();
  sendSuccess(res, { reset: true });
}

function callTool(req: Request, res: Response): void {
  const toolName = String(req.params.tool_name);
  const outcome = runTool(toolName, req.body);
  if (outcome.kind === "not_implemented") {
    sendError(res, "invalid_request", `Tool "${outcome.tool}" is defined but not implemented yet.`, 501);
    return;
  }
  sendSuccess(res, outcome.data);
}

function unknownRoute(_req: Request, res: Response): void {
  sendError(res, "not_found", "Unknown endpoint. Use GET /tools, POST /tools/<tool_name> or POST /reset.");
}

// Express recognises error middleware by its four parameters, so `next` must stay.
function handleError(error: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (error instanceof ToolError) {
    sendError(res, error.code, error.message);
    return;
  }
  if (error instanceof SyntaxError && "body" in error) {
    sendError(res, "invalid_request", "Request body must be valid JSON.");
    return;
  }
  // Body-parser rejections (too large, bad encoding) carry a 4xx status and are the client's fault.
  const status = typeof error === "object" && error !== null && "status" in error ? Number(error.status) : 0;
  if (status >= 400 && status < 500) {
    sendError(res, "invalid_request", "The request body could not be read (it may be too large or badly encoded).", status);
    return;
  }
  console.error(error);
  sendError(res, "invalid_request", "The request could not be processed.", 500);
}

export function createApp(): express.Express {
  const app = express();
  app.use(express.json({ limit: "100kb" }));

  app.get("/tools", listTools);
  app.post("/reset", reset);
  app.post("/tools/:tool_name", callTool);

  app.use(unknownRoute);
  app.use(handleError);
  return app;
}

export const app = createApp();
