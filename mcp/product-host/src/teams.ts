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

export const TEAM_BOOTSTRAP_PATH = "/rest/v1/rpc/product_team_bootstrap";

export type TeamEnrollmentFailure = "identity" | "unauthorized" | "forbidden" | "upstream";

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

export function createTeamService(deps: TeamServiceDeps): TeamService {
  const { config } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 10_000;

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
  };
}
