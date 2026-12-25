// MCP surface: two read-only tools over the `sprawnosci` catalog plus two
// owner-scoped personal task tools. There is no SQL executor, no arbitrary URL
// fetch, no admin surface and no way to address another user's rows: every
// task request runs under the caller's Supabase session through RLS.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { SERVICE_NAME, SERVICE_VERSION } from "./config.ts";
import type { Logger } from "./logger.ts";
import {
  ASPEKTY,
  CountUnavailableError,
  InvalidArgumentError,
  POZIOMY,
  PostgrestError,
  SprawnoscNotFoundError,
  type SprawnoscRepository,
} from "./supabase.ts";
import {
  MUTABLE_TASK_STATUSES,
  TASK_STATUSES,
  TASKS_LIMIT_DEFAULT,
  TASKS_LIMIT_MAX,
  TaskNotFoundError,
  TaskVersionConflictError,
  type TaskService,
} from "./tasks.ts";
import {
  TEAM_TASK_MUTABLE_STATUSES,
  TEAM_TASK_STATUSES,
  TEAM_TASKS_LIMIT_DEFAULT,
  TEAM_TASKS_LIMIT_MAX,
  TeamActivityNotFoundError,
  TeamTaskNotFoundError,
  TeamTaskVersionConflictError,
  type TeamTaskService,
} from "./team-tasks.ts";
import {
  GoogleConsentError,
  GoogleIdempotencyConflictError,
  GoogleNotConnectedError,
  GooglePermissionError,
  GoogleReconnectRequiredError,
  GoogleUpstreamError,
  GoogleWriteInProgressError,
  type GoogleIntegrationService,
} from "./google-integrations.ts";
import { TeamActionError, type TeamService } from "./teams.ts";

export interface McpServerDeps {
  repository: SprawnoscRepository;
  tasks: TaskService;
  teamTasks: TeamTaskService;
  teamTasksPocEnabled: boolean;
  teams: TeamService;
  googleIntegration?: GoogleIntegrationService | undefined;
  userId: string;
  /** Bearer token of the calling user; PostgREST/RLS runs as that user. */
  accessToken: string;
  logger: Logger;
  /**
   * Deployment environment reported alongside every result (`MCP_ENVIRONMENT`).
   * Informational only: it never influences which rows are read.
   */
  environment: string;
}

const LIMIT_DEFAULT = 25;
const LIMIT_MAX = 100;

function jsonResult(payload: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function toolError(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

function describeFailure(error: unknown, tool: string, logger: Logger): string {
  if (error instanceof SprawnoscNotFoundError) return error.message;
  if (error instanceof TaskNotFoundError) return error.message;
  if (error instanceof TaskVersionConflictError) return error.message;
  if (error instanceof TeamActivityNotFoundError) return error.message;
  if (error instanceof TeamTaskNotFoundError) return error.message;
  if (error instanceof TeamTaskVersionConflictError) return error.message;
  if (error instanceof InvalidArgumentError) return `invalid arguments: ${error.message}`;
  if (error instanceof TeamActionError) {
    return error.reason === "invalid"
      ? "invitation is invalid or no longer available"
      : error.reason === "denied"
        ? "team action is not authorized"
        : "team service request failed";
  }
  if (error instanceof GoogleNotConnectedError) return "Google integration is not connected";
  if (error instanceof GoogleReconnectRequiredError) return "Google integration requires reconnection";
  if (error instanceof GoogleConsentError) return "required Google consent was not granted";
  if (error instanceof GooglePermissionError) return "Google denied the requested operation";
  if (error instanceof GoogleWriteInProgressError) return "Google write is still in progress; retry with the same key";
  if (error instanceof GoogleIdempotencyConflictError) return "idempotency key was used for a different request";
  if (error instanceof GoogleUpstreamError) {
    logger.warn("Google integration request failed", { tool, status: error.status, retryable: error.retryable });
    return "Google integration request failed";
  }
  if (error instanceof CountUnavailableError) {
    logger.warn("postgrest total count unavailable", { tool });
    return error.message;
  }
  if (error instanceof PostgrestError) {
    logger.warn("postgrest request failed", { tool, status: error.status });
    return error.message;
  }
  logger.error("unexpected tool failure", {
    tool,
    reason: error instanceof Error ? error.name : typeof error,
  });
  return "internal error while handling the tool request";
}

export function createProductMcpServer(deps: McpServerDeps): McpServer {
  const {
    repository,
    tasks,
    teamTasks,
    teamTasksPocEnabled,
    teams,
    googleIntegration,
    userId,
    accessToken,
    logger,
    environment,
  } = deps;

  const server = new McpServer(
    { name: SERVICE_NAME, version: SERVICE_VERSION },
    {
      instructions:
        "Żar i Szlif product tools for the signed-in user. list_sprawnosci/get_sprawnosc " +
        "read the sprawności catalog. list_tasks/manage_task read and change only the " +
        "caller's own personal tasks; manage_task writes to the product database. Team " +
        "tools use the signed-in user's team permissions. Google writes require the user's " +
        "separate Google authorization and never accept provider tokens." +
        (teamTasksPocEnabled
          ? " Team activities and tasks are scoped to the caller's active team; team task " +
            "creation is leader-only and status changes are assignee-only. These tools are " +
            "enabled only for the isolated test POC."
          : ""),
    },
  );

  server.registerTool(
    "team_overview",
    {
      title: "View team",
      description:
        "Read the signed-in user's team, visible memberships and invitations. The database " +
        "applies team and recipient visibility; results omit member email addresses.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        return jsonResult({ environment, ...(await teams.overview(accessToken)) });
      } catch (error) {
        return toolError(describeFailure(error, "team_overview", logger));
      }
    },
  );

  server.registerTool(
    "manage_team_invitation",
    {
      title: "Manage team invitation",
      description:
        "Invite an existing product account by email, accept your invitation, or revoke/resend " +
        "an invitation for your own team. The database authorizes each action from this signed-in " +
        "user; this tool does not send email or accept a team/user identity.",
      inputSchema: {
        action: z.enum(["invite", "accept", "revoke", "resend"]).describe("Invitation operation."),
        email: z.string().trim().email().max(320).optional().describe("invite only: existing account email."),
        invitation_id: z.string().uuid().optional().describe("accept/revoke/resend: invitation id."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        if (args.action === "invite") {
          if (!args.email) return toolError("invalid arguments: email is required for invite");
          return jsonResult({ environment, invitation_id: await teams.invite(accessToken, args.email) });
        }
        if (!args.invitation_id) {
          return toolError(`invalid arguments: invitation_id is required for ${args.action}`);
        }
        if (args.action === "accept") {
          return jsonResult({
            environment,
            team_id: await teams.acceptInvitation(accessToken, args.invitation_id),
          });
        }
        const expiresAt =
          args.action === "revoke"
            ? await teams.revokeInvitation(accessToken, args.invitation_id)
            : await teams.resendInvitation(accessToken, args.invitation_id);
        return jsonResult({
          environment,
          ...(args.action === "revoke" ? { revoked_at: expiresAt } : { expires_at: expiresAt }),
        });
      } catch (error) {
        return toolError(describeFailure(error, "manage_team_invitation", logger));
      }
    },
  );

  server.registerTool(
    "google_integration_status",
    {
      title: "Google integration status",
      description: "Read only the signed-in user's optional Google Calendar/Tasks connection status.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const status = googleIntegration
          ? await googleIntegration.status(accessToken)
          : {
              configured: false,
              connected: false,
              status: "unavailable" as const,
              googleEmail: null,
              timeZone: null,
              calendarReady: false,
              taskListReady: false,
            };
        return jsonResult({ environment, ...status });
      } catch (error) {
        return toolError(describeFailure(error, "google_integration_status", logger));
      }
    },
  );

  if (googleIntegration) {
    server.registerTool(
      "create_calendar_event",
      {
        title: "Create Google Calendar event",
        description:
          "Create an event in the signed-in user's connected Żar i Szlif calendar. Requires " +
          "prior user-authorized Google Calendar consent; idempotency_key makes retries safe.",
        inputSchema: {
          title: z.string().trim().min(1).max(200),
          description: z.string().max(4000).nullable().optional(),
          location: z.string().max(500).nullable().optional(),
          start: z.string().min(1).describe("ISO 8601 date-time."),
          end: z.string().min(1).describe("ISO 8601 date-time."),
          time_zone: z.string().optional(),
          idempotency_key: z.string().min(8).max(128),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async (args) => {
        try {
          const result = await googleIntegration.createCalendarEvent(accessToken, userId, {
            title: args.title,
            description: args.description,
            location: args.location,
            start: args.start,
            end: args.end,
            timeZone: args.time_zone,
            idempotencyKey: args.idempotency_key,
          });
          return jsonResult({ environment, ...result });
        } catch (error) {
          return toolError(describeFailure(error, "create_calendar_event", logger));
        }
      },
    );

    server.registerTool(
      "create_google_task",
      {
        title: "Create Google Task",
        description:
          "Create a task in the signed-in user's connected Żar i Szlif Google task list. " +
          "Requires prior user-authorized Google Tasks consent; idempotency_key makes retries safe.",
        inputSchema: {
          title: z.string().trim().min(1).max(200),
          notes: z.string().max(4000).nullable().optional(),
          due: z.string().nullable().optional().describe("Optional ISO 8601 due date."),
          idempotency_key: z.string().min(8).max(128),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async (args) => {
        try {
          const result = await googleIntegration.createTask(accessToken, userId, {
            title: args.title,
            notes: args.notes,
            due: args.due,
            idempotencyKey: args.idempotency_key,
          });
          return jsonResult({ environment, ...result });
        } catch (error) {
          return toolError(describeFailure(error, "create_google_task", logger));
        }
      },
    );
  }

  server.registerTool(
    "list_sprawnosci",
    {
      title: "List sprawności",
      description:
        "Read-only list of Żar i Szlif sprawności (skills) from the product catalog. " +
        "Filter by free-text query (tytul/opis), poziom, aspekt or grupa; paginated with limit/offset. " +
        "Returns the matching page in `items` and the exact total number of matching rows in `count`, " +
        "so `offset + items.length < count` means another page exists.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Case-insensitive match on tytul or opis."),
        poziom: z.enum(POZIOMY).optional().describe("Skill level."),
        aspekt: z.enum(ASPEKTY).optional().describe("Development aspect."),
        grupa: z.string().optional().describe("Exact group identifier."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(LIMIT_MAX)
          .optional()
          .describe(`Page size, 1-${LIMIT_MAX} (default ${LIMIT_DEFAULT}).`),
        offset: z.number().int().min(0).optional().describe("Rows to skip (default 0)."),
      },
    },
    async (args) => {
      try {
        const result = await repository.list(accessToken, {
          query: args.query,
          poziom: args.poziom,
          aspekt: args.aspekt,
          grupa: args.grupa,
          limit: args.limit ?? LIMIT_DEFAULT,
          offset: args.offset ?? 0,
        });
        return jsonResult({ environment, ...result });
      } catch (error) {
        return toolError(describeFailure(error, "list_sprawnosci", logger));
      }
    },
  );

  server.registerTool(
    "get_sprawnosc",
    {
      title: "Get sprawność",
      description: "Read one Żar i Szlif sprawność by its catalog id. Returns a tool error when absent.",
      inputSchema: {
        id: z.string().min(1).describe("Catalog id of the sprawność."),
      },
    },
    async (args) => {
      if (args.id.trim() === "") return toolError("invalid arguments: id must be a non-empty string");
      try {
        return jsonResult({ environment, ...(await repository.get(accessToken, args.id)) });
      } catch (error) {
        return toolError(describeFailure(error, "get_sprawnosc", logger));
      }
    },
  );

  server.registerTool(
    "list_tasks",
    {
      title: "List personal tasks",
      description:
        "Read the signed-in user's own personal tasks. Archived tasks are excluded unless " +
        "status=archived is requested. Paginated with limit/offset; `count` is the exact " +
        "total number of matching rows.",
      inputSchema: {
        status: z
          .enum(TASK_STATUSES)
          .optional()
          .describe("Filter by status; archived tasks are excluded by default."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(TASKS_LIMIT_MAX)
          .optional()
          .describe(`Page size, 1-${TASKS_LIMIT_MAX} (default ${TASKS_LIMIT_DEFAULT}).`),
        offset: z.number().int().min(0).optional().describe("Rows to skip (default 0)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const result = await tasks.list(accessToken, {
          status: args.status,
          limit: args.limit ?? TASKS_LIMIT_DEFAULT,
          offset: args.offset ?? 0,
        });
        return jsonResult({ environment, ...result });
      } catch (error) {
        return toolError(describeFailure(error, "list_tasks", logger));
      }
    },
  );

  server.registerTool(
    "manage_task",
    {
      title: "Manage personal task",
      description:
        "Create, update, archive or reopen one of the signed-in user's own personal tasks. " +
        "update/archive/reopen require task_id and expected_version (from a previous read) and " +
        "fail on a version conflict instead of overwriting a concurrent change. create may " +
        "carry idempotency_key so a retry returns the task created by the first attempt.",
      inputSchema: {
        action: z.enum(["create", "update", "archive", "reopen"]).describe("Operation to perform."),
        task_id: z.string().uuid().optional().describe("Task id; required except for create."),
        expected_version: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Version read earlier; required except for create."),
        idempotency_key: z
          .string()
          .min(8)
          .max(128)
          .optional()
          .describe("create only: retry-safe key."),
        title: z.string().min(1).max(200).optional().describe("update: new title."),
        description: z
          .string()
          .max(4000)
          .nullable()
          .optional()
          .describe("update: new description, or null to clear."),
        due_at: z
          .string()
          .nullable()
          .optional()
          .describe("update: ISO 8601 due date-time, or null to clear."),
        status: z
          .enum(MUTABLE_TASK_STATUSES)
          .optional()
          .describe("update: new status (use the archive/reopen actions for archived)."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const task = await tasks.manage(accessToken, {
          action: args.action,
          taskId: args.task_id,
          expectedVersion: args.expected_version,
          idempotencyKey: args.idempotency_key,
          title: args.title,
          description: args.description,
          dueAt: args.due_at,
          status: args.status,
        });
        return jsonResult({ environment, task });
      } catch (error) {
        return toolError(describeFailure(error, "manage_task", logger));
      }
    },
  );

  if (!teamTasksPocEnabled) return server;

  server.registerTool(
    "create_team_activity",
    {
      title: "Create team activity",
      description:
        "Create an activity for the signed-in leader's active team. The server derives the " +
        "team and creator from the Supabase session; no team or acting user can be supplied.",
      inputSchema: {
        title: z.string().min(1).max(200),
        description: z.string().max(4000).nullable().optional(),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        return jsonResult({
          environment,
          activity: await teamTasks.createActivity(accessToken, {
            title: args.title,
            description: args.description,
          }),
        });
      } catch (error) {
        return toolError(describeFailure(error, "create_team_activity", logger));
      }
    },
  );

  server.registerTool(
    "get_team_activity",
    {
      title: "Get team activity",
      description: "Read one activity visible to the signed-in user's active team.",
      inputSchema: { activity_id: z.string().uuid() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        return jsonResult({
          environment,
          activity: await teamTasks.getActivity(accessToken, args.activity_id),
        });
      } catch (error) {
        return toolError(describeFailure(error, "get_team_activity", logger));
      }
    },
  );

  server.registerTool(
    "create_team_task",
    {
      title: "Assign team task",
      description:
        "Create an activity-linked task for an active member of the signed-in leader's team. " +
        "Creation is idempotent by idempotency_key; the assignee and acting leader cannot " +
        "be changed by request-supplied identity fields.",
      inputSchema: {
        activity_id: z.string().uuid(),
        assignee_id: z.string().uuid(),
        title: z.string().min(1).max(200),
        description: z.string().max(4000).nullable().optional(),
        due_at: z.string().datetime({ offset: true }).nullable().optional(),
        idempotency_key: z.string().min(8).max(128),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        return jsonResult({
          environment,
          task: await teamTasks.createTask(accessToken, {
            activityId: args.activity_id,
            assigneeId: args.assignee_id,
            title: args.title,
            description: args.description,
            dueAt: args.due_at,
            idempotencyKey: args.idempotency_key,
          }),
        });
      } catch (error) {
        return toolError(describeFailure(error, "create_team_task", logger));
      }
    },
  );

  server.registerTool(
    "list_team_tasks",
    {
      title: "List visible team tasks",
      description:
        "List team tasks visible to the caller: all active-team tasks for its leader, or " +
        "only assigned tasks for a member. Archived rows are hidden by default.",
      inputSchema: {
        status: z.enum(TEAM_TASK_STATUSES).optional(),
        limit: z.number().int().min(1).max(TEAM_TASKS_LIMIT_MAX).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        return jsonResult({
          environment,
          ...(await teamTasks.listTasks(accessToken, {
            status: args.status,
            limit: args.limit ?? TEAM_TASKS_LIMIT_DEFAULT,
            offset: args.offset ?? 0,
          })),
        });
      } catch (error) {
        return toolError(describeFailure(error, "list_team_tasks", logger));
      }
    },
  );

  server.registerTool(
    "get_team_task",
    {
      title: "Get visible team task",
      description: "Read one team task visible to the signed-in leader or assigned member.",
      inputSchema: { task_id: z.string().uuid() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        return jsonResult({
          environment,
          task: await teamTasks.getTask(accessToken, args.task_id),
        });
      } catch (error) {
        return toolError(describeFailure(error, "get_team_task", logger));
      }
    },
  );

  server.registerTool(
    "manage_team_task",
    {
      title: "Update team task",
      description:
        "Update the assigned member's task status, complete it, or archive it. Every action " +
        "requires the version from a previous read; a stale version is rejected. Only the " +
        "assignee can change status or complete; the leader or assignee can archive.",
      inputSchema: {
        action: z.enum(["update", "complete", "archive"]),
        task_id: z.string().uuid(),
        expected_version: z.number().int().min(1),
        status: z.enum(TEAM_TASK_MUTABLE_STATUSES).optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        if (args.action === "update") {
          if (args.status === undefined) {
            throw new InvalidArgumentError("status is required for update");
          }
          return jsonResult({
            environment,
            task: await teamTasks.manageTask(accessToken, {
              action: "update",
              taskId: args.task_id,
              expectedVersion: args.expected_version,
              status: args.status,
            }),
          });
        }
        if (args.status !== undefined) {
          throw new InvalidArgumentError(`${args.action} does not accept status`);
        }
        return jsonResult({
          environment,
          task: await teamTasks.manageTask(accessToken, {
            action: args.action,
            taskId: args.task_id,
            expectedVersion: args.expected_version,
          }),
        });
      } catch (error) {
        return toolError(describeFailure(error, "manage_team_task", logger));
      }
    },
  );

  return server;
}
