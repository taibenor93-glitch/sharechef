-- 2026-12-23: remember WHICH cook a session belongs to, so a cook is counted
-- exactly once even when the phone reconnects. Holds the id its public.cooks row
-- has (or will get when the user first speaks).
-- Additive only: deletes nothing, changes no existing rows.
-- Run this BEFORE deploying the matching server.js.
alter table public.cook_sessions
  add column if not exists cook_id uuid;
