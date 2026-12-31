-- One lifetime courtesy cook, held until the first month the user needs it.
-- No customer identifiers belong in this migration. Provision separately by Auth id.
CREATE TABLE public.cook_bonuses (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  granted_at timestamptz NOT NULL DEFAULT now(),
  redeemed_at timestamptz,
  redeemed_cook_id uuid UNIQUE,
  CHECK ((redeemed_at IS NULL) = (redeemed_cook_id IS NULL))
);
ALTER TABLE public.cook_bonuses ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.cook_bonuses FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, UPDATE(redeemed_at, redeemed_cook_id) ON public.cook_bonuses TO service_role;
CREATE POLICY bonus_read ON public.cook_bonuses FOR SELECT TO service_role USING (true);
CREATE POLICY bonus_redeem ON public.cook_bonuses FOR UPDATE TO service_role
  USING (redeemed_at IS NULL) WITH CHECK (redeemed_at IS NOT NULL);

-- NULL cook id is a preview, e.g. opening a socket. Redemption and cook
-- recording share one transaction. Only the verified server calls this RPC.
CREATE FUNCTION public.try_bonus_cook(p_user_id uuid, p_cook_id uuid, p_base_limit integer)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  month_start timestamptz := date_trunc('month', now(), 'UTC');
  used bigint;
BEGIN
  IF p_user_id IS NULL OR p_base_limit IS NULL OR p_base_limit < 1 THEN RETURN false; END IF;
  IF p_cook_id IS NULL THEN
    RETURN EXISTS (SELECT 1 FROM public.cook_bonuses
                   WHERE user_id = p_user_id AND redeemed_at IS NULL);
  END IF;

  PERFORM 1 FROM public.cook_bonuses
    WHERE user_id = p_user_id AND redeemed_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    -- A retried redemption may see a row no longer eligible for UPDATE.
    RETURN EXISTS (SELECT 1 FROM public.cook_bonuses
                   WHERE user_id = p_user_id AND redeemed_cook_id = p_cook_id);
  END IF;
  IF EXISTS (SELECT 1 FROM public.cooks WHERE id = p_cook_id AND user_id = p_user_id)
    THEN RETURN true; END IF;
  SELECT count(*) INTO used FROM public.cooks
    WHERE user_id = p_user_id AND started_at >= month_start;
  IF used > p_base_limit THEN RETURN false; END IF;
  INSERT INTO public.cooks(id, user_id, started_at) VALUES (p_cook_id, p_user_id, now());
  -- The UTC month may have changed since the server checked usage.
  IF used = p_base_limit THEN
    UPDATE public.cook_bonuses SET redeemed_at = now(), redeemed_cook_id = p_cook_id
      WHERE user_id = p_user_id AND redeemed_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'Bonus could not be redeemed'; END IF;
  END IF;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.try_bonus_cook(uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.try_bonus_cook(uuid, uuid, integer) TO service_role;
