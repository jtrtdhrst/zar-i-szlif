// First-use team enrollment for every authenticated Product entry path.
//
// Membership is provisioned by the database, not by this service: the ZARI-670
// migration's product_team_bootstrap() is the single idempotent entry point
// (per-user advisory lock, one-active-membership unique index). Calling it from
// /mcp and /api/tasks gives a verified user exactly one team on first access
// even when the Web team panel is never mounted. No argument can choose a
// team, move a member or set a role: the caller is auth.uid().
//
// Fail-closed policy: an identity the database cannot enroll is refused
// instead of being served unenrolled.

import type { SupabaseConfig } from "./supabase.ts";
import { InvalidArgumentError, PostgrestError } from "./supabase.ts";

export const TEAM_BOOTSTRAP_PATH = "/rest/v1/rpc/product_team_bootstrap";
const TEAM_TABLES = {
  teams: "product_teams",
  memberships: "product_team_memberships",
  invitations: "product_team_invitations",
} as const;

export type TeamEnrollmentFailure = "identity" | "unauthorized" | "forbidden" | "upstream";
export type TeamActionFailure = "invalid" | "denied" | "upstream";

export class TeamActionError extends Error {
  readonly reason: TeamActionFailure;

  constructor(reason: TeamActionFailure, message: string) {
    super(message);
    this.name = "TeamActionError";
    this.reason = reason;
  }
}

export interface TeamOverview {
  teams: Array<{ id: string; name: string; retired_at: string | null }>;
  members: Array<{ user_id: string; role: string; joined_at: string; left_at: string | null }>;
  invitations: Array<{
    id: string;
    invitee_id: string;
    created_at: string;
    expires_at: string;
    accepted_at: string | null;
    revoked_at: string | null;
  }>;
}

export class TeamEnrollmentError extends Error {
  readonly reason: TeamEnrollmentFailure;

  constructor(reason: TeamEnrollmentFailure, message: string) {
    super(message);
    this.name = "TeamEnrollmentError";
    this.reason = reason;
  }
}

export interface TeamService {
  /** Ensure the caller has exactly one active team; returns its id. */
  ensure(accessToken: string): Promise<string>;
  overview(accessToken: string): Promise<TeamOverview>;
  invite(accessToken: string, email: string): Promise<string>;
  acceptInvitation(accessToken: string, invitationId: string): Promise<string>;
  revokeInvitation(accessToken: string, invitationId: string): Promise<string>;
  resendInvitation(accessToken: string, invitationId: string): Promise<string>;
}

export interface TeamServiceDeps {
  config: SupabaseConfig;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function teamBootstrapUrl(config: SupabaseConfig): string {
  return `${config.url}${TEAM_BOOTSTRAP_PATH}`;
}

// SQLSTATEs product_team_bootstrap() raises for an identity it cannot enroll:
// 22023 absent/invalid email, 23514 malformed normalized address, 23505 an
// address already mirrored by another account. They collapse into one opaque
// outcome so the caller learns nothing about another account.
const IDENTITY_REJECTION_SQLSTATES = new Set(["22023", "23505", "23514"]);

function sqlState(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const code = (parsed as Record<string, unknown>).code;
      if (typeof code === "string") return code;
    }
  } catch {
    // Non-JSON error body: nothing to classify.
  }
  return undefined;
}

function actionFailure(status: number, body: string): TeamActionError {
  const state = sqlState(body);
  if (status === 401 || status === 403 || state === "42501") {
    return new TeamActionError("denied", "team action is not authorized");
  }
  if (state === "22023" || state === "P0002") {
    return new TeamActionError("invalid", "invitation is invalid or no longer available");
  }
  return new TeamActionError("upstream", "team service request failed");
}

function invitationId(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new InvalidArgumentError("invitation_id must be a UUID");
  }
  return value;
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new PostgrestError(0, "team service returned an invalid row");
  }
  return value as Record<string, unknown>;
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== "string" || value === "") {
    throw new PostgrestError(0, `team service returned an invalid ${field}`);
  }
  return value;
}

function nullableText(value: unknown, field: string): string | null {
  if (value === null || typeof value === "string") return value;
  throw new PostgrestError(0, `team service returned an invalid ${field}`);
}

export function createTeamService(deps: TeamServiceDeps): TeamService {
  const { config } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 10_000;

  async function request(accessToken: string, path: string, method: "GET" | "POST", body?: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchImpl(`${config.url}${path}`, {
        method,
        headers: {
          apikey: config.anonKey,
          authorization: `Bearer ${accessToken}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new TeamActionError("upstream", "team service request failed");
    }

    const text = await response.text();
    if (!response.ok) throw actionFailure(response.status, text);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new PostgrestError(response.status, "team service returned a non-JSON body");
    }
  }

  async function rpc(accessToken: string, name: string, args: Record<string, unknown>): Promise<string> {
    const result = await request(accessToken, `/rest/v1/rpc/${name}`, "POST", args);
    if (typeof result !== "string" || result === "") {
      throw new PostgrestError(0, "team service returned no result");
    }
    return result;
  }

  async function list(accessToken: string, table: string, columns: string): Promise<Record<string, unknown>[]> {
    const query = new URLSearchParams({ select: columns, limit: "100" });
    if (table === TEAM_TABLES.invitations) query.set("order", "created_at.desc");
    const result = await request(accessToken, `/rest/v1/${table}?${query}`, "GET");
    if (!Array.isArray(result)) throw new PostgrestError(0, "team service returned an invalid list");
    return result.map(record);
  }

  return {
    async ensure(accessToken) {
      let response: Response;
      try {
        response = await fetchImpl(teamBootstrapUrl(config), {
          method: "POST",
          headers: {
            apikey: config.anonKey,
            authorization: `Bearer ${accessToken}`,
            accept: "application/json",
            "content-type": "application/json",
          },
          // The function takes no argument: identity and email come from the
          // signed token, never from the request body.
          body: "{}",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        throw new TeamEnrollmentError("upstream", "team enrollment request failed");
      }

      const body = await response.text();
      if (!response.ok) {
        if (response.status === 401) {
          throw new TeamEnrollmentError("unauthorized", "the access token was rejected");
        }
        if (response.status === 403) {
          throw new TeamEnrollmentError("forbidden", "team enrollment is not permitted");
        }
        const state = sqlState(body);
        if (
          (response.status === 400 || response.status === 422) &&
          state !== undefined &&
          IDENTITY_REJECTION_SQLSTATES.has(state)
        ) {
          throw new TeamEnrollmentError("identity", "the identity cannot be enrolled in a team");
        }
        throw new TeamEnrollmentError("upstream", "team enrollment failed upstream");
      }

      let teamId: unknown;
      try {
        teamId = JSON.parse(body);
      } catch {
        throw new TeamEnrollmentError("upstream", "team enrollment returned a non-JSON body");
      }
      if (typeof teamId !== "string" || teamId.trim() === "") {
        throw new TeamEnrollmentError("upstream", "team enrollment returned no team");
      }
      return teamId;
    },
    async overview(accessToken) {
      const [teams, members, invitations] = await Promise.all([
        list(accessToken, TEAM_TABLES.teams, "id,name,retired_at"),
        list(accessToken, TEAM_TABLES.memberships, "user_id,role,joined_at,left_at"),
        list(accessToken, TEAM_TABLES.invitations, "id,invitee_id,created_at,expires_at,accepted_at,revoked_at"),
      ]);
      return {
        teams: teams.map((row) => ({
          id: requiredText(row.id, "team id"),
          name: requiredText(row.name, "team name"),
          retired_at: nullableText(row.retired_at, "team retirement time"),
        })),
        members: members.map((row) => ({
          user_id: requiredText(row.user_id, "member id"),
          role: requiredText(row.role, "member role"),
          joined_at: requiredText(row.joined_at, "member join time"),
          left_at: nullableText(row.left_at, "member leave time"),
        })),
        invitations: invitations.map((row) => ({
          id: requiredText(row.id, "invitation id"),
          invitee_id: requiredText(row.invitee_id, "invitee id"),
          created_at: requiredText(row.created_at, "invitation creation time"),
          expires_at: requiredText(row.expires_at, "invitation expiry time"),
          accepted_at: nullableText(row.accepted_at, "invitation acceptance time"),
          revoked_at: nullableText(row.revoked_at, "invitation revocation time"),
        })),
      };
    },
    async invite(accessToken, email) {
      const normalized = email.trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+$/.test(normalized) || normalized.length > 320) {
        throw new InvalidArgumentError("email must be a valid address");
      }
      return rpc(accessToken, "product_team_invite", { p_email: normalized });
    },
    async acceptInvitation(accessToken, id) {
      return rpc(accessToken, "product_team_accept_invitation", { p_invitation_id: invitationId(id) });
    },
    async revokeInvitation(accessToken, id) {
      return rpc(accessToken, "product_team_revoke_invitation", { p_invitation_id: invitationId(id) });
    },
    async resendInvitation(accessToken, id) {
      return rpc(accessToken, "product_team_resend_invitation", { p_invitation_id: invitationId(id) });
    },
  };
}
