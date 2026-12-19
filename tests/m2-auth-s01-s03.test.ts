import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { GET as getAdminHealth } from "@/app/api/admin/health/route";
import { POST as postLogin } from "@/app/api/auth/login/route";
import { POST as postLogout } from "@/app/api/auth/logout/route";
import { GET as getMe } from "@/app/api/auth/me/route";
import { POST as postRegister } from "@/app/api/auth/register/route";
import { POST as postEvents } from "@/app/api/events/route";
import { GET as getExplore } from "@/app/api/explore/route";
import { GET as getFeed } from "@/app/api/feed/route";
import { GET as getPreferences } from "@/app/api/preferences/route";
import { GET as getProgress } from "@/app/api/progress/route";
import { PUT as putSaved } from "@/app/api/saved/[id]/route";
import { GET as getSaved } from "@/app/api/saved/route";
import { checkRateLimit, resetRateLimits } from "@/lib/api/rate-limit";
import { createInviteCode, createSessionForUser, createUserAccount } from "@/lib/auth";
import { getDbClient, resetDbClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { M1_FIXTURE_ARTICLES } from "@/lib/fixtures/m1-articles";
import { formatSafeLog, REDACTED_VALUE, redactSensitiveData } from "@/lib/security/redact";

describe("M2 Auth, Authorization & Secret Redaction (S01, S03)", () => {
  afterEach(async () => {
    resetRateLimits();
    await resetDbClient();
  });

  it("S01: rejects unauthenticated requests with standard {code, message, request_id} 401 errors", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const endpoints: Array<Promise<Response>> = [
      getFeed(new Request("http://127.0.0.1/api/feed")),
      getPreferences(new Request("http://127.0.0.1/api/preferences")),
      getSaved(new Request("http://127.0.0.1/api/saved")),
      getExplore(new Request("http://127.0.0.1/api/explore")),
      getProgress(new Request("http://127.0.0.1/api/progress")),
      getAdminHealth(new Request("http://127.0.0.1/api/admin/health")),
      postEvents(
        new Request("http://127.0.0.1/api/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        }),
      ),
    ];

    for (const promise of endpoints) {
      const res = await promise;
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.code).toBe("UNAUTHORIZED");
      expect(typeof body.message).toBe("string");
      expect(typeof body.request_id).toBe("string");
    }
  });

  it("S01: enforces invite-only registration, cross-user isolation, and owner-only admin routes", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    // Invalid invite code rejected
    const badInvite = await postRegister(
      new Request("http://127.0.0.1/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "intruder@example.com",
          password: "SuperSecretPassword1!",
          invite_code: "INVALID-CODE",
        }),
      }),
    );
    expect(badInvite.status).toBe(403);

    // Valid single-use invite code registers User A (reader)
    await createInviteCode(db, "INVITE-READER-1", { role: "reader", maxUses: 1 });
    const regA = await postRegister(
      new Request("http://127.0.0.1/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "alice@example.com",
          password: "AlicePassword123!",
          invite_code: "INVITE-READER-1",
        }),
      }),
    );
    expect(regA.status).toBe(201);
    const cookieA = regA.headers.get("set-cookie") ?? "";
    expect(cookieA).toContain("xcura_session=");
    expect(cookieA).toContain("HttpOnly");

    // Reusing single-use invite fails
    const reuseInvite = await postRegister(
      new Request("http://127.0.0.1/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "bob@example.com",
          password: "BobPassword123!",
          invite_code: "INVITE-READER-1",
        }),
      }),
    );
    expect(reuseInvite.status).toBe(403);

    // Create User B (reader) and Owner account
    const userB = await createUserAccount(db, {
      email: "bob@example.com",
      password: "BobPassword123!",
      role: "reader",
    });
    const sessionB = await createSessionForUser(db, userB.id);

    const ownerUser = await createUserAccount(db, {
      email: "owner@example.com",
      password: "OwnerPassword123!",
      role: "owner",
    });
    const ownerSession = await createSessionForUser(db, ownerUser.id);

    // Alice saves an article; Bob's /api/saved MUST NOT see Alice's bookmark
    const articleId = M1_FIXTURE_ARTICLES[0]!.id;
    const saveA = await putSaved(
      new Request(`http://127.0.0.1/api/saved/${articleId}`, {
        method: "PUT",
        headers: { cookie: cookieA.split(";")[0]! },
      }),
      { params: Promise.resolve({ id: articleId }) },
    );
    expect(saveA.status).toBe(200);

    const savedB = await getSaved(
      new Request("http://127.0.0.1/api/saved", {
        headers: { authorization: `Bearer ${sessionB.token}` },
      }),
    );
    expect(savedB.status).toBe(200);
    const savedBJson = await savedB.json();
    expect(savedBJson.items).toEqual([]);

    // Alice fetches feed page 1; Bob CANNOT use Alice's cursor (403 FORBIDDEN)
    const feedA = await getFeed(
      new Request("http://127.0.0.1/api/feed?limit=5", {
        headers: { cookie: cookieA.split(";")[0]! },
      }),
    );
    expect(feedA.status).toBe(200);
    const feedAJson = await feedA.json();
    expect(feedAJson.next_cursor).toBeTruthy();

    const hijackCursor = await getFeed(
      new Request(`http://127.0.0.1/api/feed?cursor=${encodeURIComponent(feedAJson.next_cursor)}`, {
        headers: { authorization: `Bearer ${sessionB.token}` },
      }),
    );
    expect(hijackCursor.status).toBe(403);

    // Reader cannot access owner-only /api/admin/health
    const readerAdmin = await getAdminHealth(
      new Request("http://127.0.0.1/api/admin/health", {
        headers: { authorization: `Bearer ${sessionB.token}` },
      }),
    );
    expect(readerAdmin.status).toBe(403);

    // Owner CAN access /api/admin/health and audit event is recorded
    const ownerAdmin = await getAdminHealth(
      new Request("http://127.0.0.1/api/admin/health", {
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
    );
    expect(ownerAdmin.status).toBe(200);
    const auditRes = await db.query<{ action: string; actor: string }>(
      "SELECT action, actor FROM audit_events WHERE action = 'admin.health.read'",
    );
    expect(auditRes.rows.length).toBe(1);
    expect(auditRes.rows[0]!.actor).toBe(ownerUser.id);

    // Logout revokes session
    const logoutRes = await postLogout(
      new Request("http://127.0.0.1/api/auth/logout", {
        method: "POST",
        headers: { cookie: cookieA.split(";")[0]! },
      }),
    );
    expect(logoutRes.status).toBe(200);

    const meAfterLogout = await getMe(
      new Request("http://127.0.0.1/api/auth/me", {
        headers: { cookie: cookieA.split(";")[0]! },
      }),
    );
    const meJson = await meAfterLogout.json();
    expect(meJson.authenticated).toBe(false);
  });

  it("S03: credentials, password hashes, tokens, and secrets are never serialized or logged", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const password = "NeverLeakPassword99!";
    await createUserAccount(db, {
      email: "sec@example.com",
      password,
      role: "owner",
    });

    const loginRes = await postLogin(
      new Request("http://127.0.0.1/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "sec@example.com", password }),
      }),
    );
    expect(loginRes.status).toBe(200);
    const loginText = await loginRes.text();
    expect(loginText).not.toContain(password);
    expect(loginText).not.toContain("password_hash");
    expect(loginText).not.toContain("scrypt$");
    expect(loginText).not.toContain("token");

    // Verify redaction utilities scrub secrets from nested objects & log strings
    const rawLog = formatSafeLog("auth.debug", {
      password: "MySecretPassword",
      api_key: "sk-1234567890abcdef1234",
      nested: {
        authorization: "Bearer abcdefghijklmnop",
        db: "postgresql://admin:hunter2@db.internal:5432/xcura",
        hash: "scrypt$0011223344556677$abcdef0123456789",
      },
    });
    expect(rawLog).not.toContain("MySecretPassword");
    expect(rawLog).not.toContain("sk-1234567890abcdef1234");
    expect(rawLog).not.toContain("abcdefghijklmnop");
    expect(rawLog).not.toContain("hunter2");
    expect(rawLog).not.toContain("scrypt$");
    expect(rawLog).toContain(REDACTED_VALUE);

    const scrubbed = redactSensitiveData({
      secret: "top-secret",
      safe: "visible",
    });
    expect(scrubbed.secret).toBe(REDACTED_VALUE);
    expect(scrubbed.safe).toBe("visible");

    // Rate limit enforcement produces 429 RATE_LIMITED
    const key = `test:${crypto.randomUUID()}`;
    checkRateLimit(key, { maxRequests: 2, windowMs: 60_000, nowMs: 1000 });
    checkRateLimit(key, { maxRequests: 2, windowMs: 60_000, nowMs: 1001 });
    expect(() =>
      checkRateLimit(key, { maxRequests: 2, windowMs: 60_000, nowMs: 1002 }),
    ).toThrow(/Too many requests/i);
  });
});
