-- Only for a disposable local PostgreSQL database with synthetic fixtures.
-- Requires the migration, roles anon/authenticated/service_role and auth.users,
-- public.cooks like the production schemas. Runs inside a rollback.
BEGIN;
INSERT INTO auth.users(id) SELECT md5('fixture-' || n)::uuid FROM generate_series(1,4) n;
INSERT INTO public.cook_bonuses(user_id) SELECT md5('fixture-' || n)::uuid FROM generate_series(1,3) n;
INSERT INTO public.cooks(id,user_id) SELECT md5(n::text)::uuid,md5('fixture-1')::uuid FROM generate_series(1,3) n;
SET LOCAL ROLE service_role;
DO $$
DECLARE
  who uuid := md5('fixture-1')::uuid;
  fresh uuid := md5('fixture-2')::uuid;
  other_user uuid := md5('fixture-4')::uuid;
  fourth uuid := md5('fourth')::uuid;
BEGIN
  IF has_table_privilege('authenticated','public.cook_bonuses','SELECT')
    OR has_table_privilege('anon','public.cook_bonuses','INSERT')
    OR has_function_privilege('authenticated','public.try_bonus_cook(uuid,uuid,integer)','EXECUTE')
    OR has_function_privilege('anon','public.try_bonus_cook(uuid,uuid,integer)','EXECUTE')
    THEN RAISE EXCEPTION 'client access'; END IF;
  IF public.try_bonus_cook(other_user,NULL,3) OR public.try_bonus_cook(other_user,fourth,3)
    THEN RAISE EXCEPTION 'wrong user'; END IF;
  IF NOT public.try_bonus_cook(who,NULL,3) OR NOT public.try_bonus_cook(who,NULL,3)
    THEN RAISE EXCEPTION 'preview'; END IF;
  IF NOT public.try_bonus_cook(who,fourth,3) OR NOT public.try_bonus_cook(who,fourth,3)
    THEN RAISE EXCEPTION 'claim or replay'; END IF;
  IF public.try_bonus_cook(who,md5('fifth')::uuid,3) OR public.try_bonus_cook(who,NULL,3)
    OR (SELECT count(*) FROM public.cooks WHERE user_id=who) <> 4
    THEN RAISE EXCEPTION 'double claim'; END IF;
  BEGIN
    PERFORM public.try_bonus_cook(fresh, fourth,3);
    RAISE EXCEPTION 'collision';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  IF NOT public.try_bonus_cook(fresh,md5('new-month')::uuid,3)
     OR NOT public.try_bonus_cook(fresh,NULL,3)
    THEN RAISE EXCEPTION 'new month should preserve bonus'; END IF;
END;
$$;
RESET ROLE;
UPDATE public.cooks SET started_at = now() - interval '2 months';
INSERT INTO public.cook_bonuses(user_id) VALUES (md5('fixture-1')::uuid) ON CONFLICT DO NOTHING;
DO $$
BEGIN
  IF public.try_bonus_cook(md5('fixture-1')::uuid,NULL,3)
    OR (SELECT count(*) FROM public.cook_bonuses WHERE redeemed_at IS NULL) <> 2
    THEN RAISE EXCEPTION 'redemption history was lost'; END IF;
END;
$$;
ROLLBACK;
