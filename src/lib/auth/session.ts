import crypto from "node:crypto";

import { ApiError } from "@/lib/api/errors";
import { getDbClient, type DbClient, type DbTxClient } from "@/lib/db";
import { DEFAULT_USER_PREFERENCES } from "@/lib/ui/preferences";
import { hashPassword, sha256Hex, verifyPassword } from "./password";

export type UserRole = "reader" | "owner";

export interface AuthSession {
  sessionId: string;
  userId: string;
  role: UserRole;
  timezone: string;
}

export interface PublicUserProfile {
  id: string;
  role: UserRole;
  timezone: string;
}

export const SESSION_COOKIE_NAME = "xcura_session";
const DEFAULT_SESSION_TTL_DAYS = 14;

export function parseSessionTokenFromRequest(request: Request): string | null {
  const authHeader = request.headers.get("authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token.length >= 16) return token;
  }

  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) return null;

  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const idx = pair.indexOf("=");
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    if (key === SESSION_COOKIE_NAME) {
      const value = decodeURIComponent(pair.slice(idx + 1).trim());
      if (value.length >= 16) return value;
    }
  }
  return null;
}

export function buildSessionCookieHeader(token: string, expiresAt: Date): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Expires=${expiresAt.toUTCString()}${secure}`;
}

export function buildClearSessionCookieHeader(): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

export async function createInviteCode(
  db: DbClient,
  code: string,
  options: { role?: UserRole; maxUses?: number; expiresAt?: Date | null } = {},
): Promise<void> {
  const role = options.role ?? "reader";
  const maxUses = options.maxUses ?? 1;
  const codeHash = sha256Hex(code.trim());
  await db.query(
    `INSERT INTO invite_codes (code_hash, role, max_uses, uses, expires_at)
     VALUES ($1, $2, $3, 0, $4)
     ON CONFLICT (code_hash) DO NOTHING`,
    [codeHash, role, maxUses, options.expiresAt ? options.expiresAt.toISOString() : null],
  );
}

export async function createUserAccount(
  db: DbClient,
  input: {
    id?: string;
    email: string;
    password: string;
    role?: UserRole;
    timezone?: string;
    inviteCode?: string;
  },
): Promise<PublicUserProfile> {
  const userId = input.id ?? crypto.randomUUID();
  const email = input.email.trim().toLowerCase();
  const timezone = input.timezone ?? DEFAULT_USER_PREFERENCES.timezone;
  const passwordHash = hashPassword(input.password);

  return db.transaction(async (tx) => {
    let resolvedRole: UserRole = input.role ?? "reader";

    if (input.inviteCode !== undefined) {
      const codeHash = sha256Hex(input.inviteCode.trim());
      const inviteRes = await tx.query<{
        role: UserRole;
        uses: number;
        max_uses: number;
        expires_at: string | null;
      }>(
        `SELECT role, uses, max_uses, expires_at
         FROM invite_codes
         WHERE code_hash = $1
         FOR UPDATE`,
        [codeHash],
      );
      const invite = inviteRes.rows[0];
      if (!invite) {
        throw new ApiError(403, "FORBIDDEN", "Invalid invite code.");
      }
      if (invite.expires_at && new Date(invite.expires_at).getTime() <= Date.now()) {
        throw new ApiError(403, "FORBIDDEN", "Invite code has expired.");
      }
      if (invite.uses >= invite.max_uses) {
        throw new ApiError(403, "FORBIDDEN", "Invite code has already been used.");
      }
      await tx.query("UPDATE invite_codes SET uses = uses + 1 WHERE code_hash = $1", [codeHash]);
      resolvedRole = invite.role;
    }

    await tx.query(
      `INSERT INTO app_users (id, role, timezone)
       VALUES ($1, $2, $3)`,
      [userId, resolvedRole, timezone],
    );

    await tx.query(
      `INSERT INTO user_credentials (user_id, email, password_hash, invite_code_used)
       VALUES ($1, $2, $3, $4)`,
      [userId, email, passwordHash, input.inviteCode ? sha256Hex(input.inviteCode.trim()) : null],
    );

    await setTransactionUserContext(tx, userId);

    await tx.query(
      `INSERT INTO preferences (user_id, version, config)
       VALUES ($1, 1, $2::jsonb)`,
      [userId, JSON.stringify({ ...DEFAULT_USER_PREFERENCES, timezone })],
    );

    return {
      id: userId,
      role: resolvedRole,
      timezone,
    };
  });
}

export async function createSessionForUser(
  db: DbClient,
  userId: string,
  ttlDays: number = DEFAULT_SESSION_TTL_DAYS,
): Promise<{ token: string; expiresAt: Date; sessionId: string }> {
  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = sha256Hex(token);
  const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);

  const res = await db.query<{ id: string }>(
    `INSERT INTO user_sessions (user_id, token_hash, expires_at)
     VALUES ($1, $2, $3)
     RETURNING id`,
    [userId, tokenHash, expiresAt.toISOString()],
  );

  return {
    token,
    expiresAt,
    sessionId: res.rows[0]!.id,
  };
}

export async function signInWithPassword(
  db: DbClient,
  email: string,
  password: string,
): Promise<{ user: PublicUserProfile; token: string; expiresAt: Date }> {
  const normalizedEmail = email.trim().toLowerCase();
  const res = await db.query<{
    user_id: string;
    password_hash: string;
    role: UserRole;
    timezone: string;
  }>(
    `SELECT c.user_id, c.password_hash, u.role, u.timezone
     FROM user_credentials c
     JOIN app_users u ON u.id = c.user_id
     WHERE c.email = $1`,
    [normalizedEmail],
  );

  const row = res.rows[0];
  if (!row || !verifyPassword(password, row.password_hash)) {
    throw new ApiError(401, "UNAUTHORIZED", "Invalid email or password.");
  }

  const session = await createSessionForUser(db, row.user_id);
  return {
    user: {
      id: row.user_id,
      role: row.role,
      timezone: row.timezone,
    },
    token: session.token,
    expiresAt: session.expiresAt,
  };
}

export async function revokeSessionByToken(db: DbClient, token: string): Promise<void> {
  const tokenHash = sha256Hex(token);
  await db.query(
    `UPDATE user_sessions
     SET revoked_at = now()
     WHERE token_hash = $1 AND revoked_at IS NULL`,
    [tokenHash],
  );
}

export async function authenticateToken(
  db: DbClient,
  token: string,
  now: Date = new Date(),
): Promise<AuthSession | null> {
  const tokenHash = sha256Hex(token);
  const res = await db.query<{
    session_id: string;
    user_id: string;
    role: UserRole;
    timezone: string;
  }>(
    `SELECT s.id AS session_id, u.id AS user_id, u.role, u.timezone
     FROM user_sessions s
     JOIN app_users u ON u.id = s.user_id
     WHERE s.token_hash = $1
       AND s.revoked_at IS NULL
       AND s.expires_at > $2`,
    [tokenHash, now.toISOString()],
  );

  const row = res.rows[0];
  if (!row) return null;

  return {
    sessionId: row.session_id,
    userId: row.user_id,
    role: row.role,
    timezone: row.timezone,
  };
}

export async function authenticateRequest(
  request: Request,
  db: DbClient = getDbClient(),
): Promise<AuthSession | null> {
  const token = parseSessionTokenFromRequest(request);
  if (!token) return null;
  return authenticateToken(db, token);
}

export async function requireAuth(
  request: Request,
  db: DbClient = getDbClient(),
): Promise<AuthSession> {
  const session = await authenticateRequest(request, db);
  if (!session) {
    throw new ApiError(401, "UNAUTHORIZED", "Authentication required.");
  }
  return session;
}

export async function requireOwner(
  request: Request,
  db: DbClient = getDbClient(),
): Promise<AuthSession> {
  const session = await requireAuth(request, db);
  if (session.role !== "owner") {
    throw new ApiError(403, "FORBIDDEN", "Owner authorization required.");
  }
  return session;
}

/**
 * Sets PostgreSQL session-local user context inside a transaction for RLS policies.
 */
export async function setTransactionUserContext(tx: DbTxClient, userId: string): Promise<void> {
  await tx.query("SELECT set_config('app.current_user_id', $1, true)", [userId]);
}
