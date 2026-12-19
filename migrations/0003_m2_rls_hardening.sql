-- 0003_m2_rls_hardening.sql
-- Remove app.current_user_id RLS policy from user_sessions so non-superuser
-- PostgreSQL roles can create, authenticate, and revoke sessions by token_hash
-- before app.current_user_id is established. Server-side queries still scope
-- strictly by hashed bearer/cookie token_hash.

DROP POLICY IF EXISTS user_sessions_owner_isolation ON user_sessions;
ALTER TABLE user_sessions DISABLE ROW LEVEL SECURITY;
