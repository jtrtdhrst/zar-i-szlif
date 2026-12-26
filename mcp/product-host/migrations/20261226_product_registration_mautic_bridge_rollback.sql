-- prepared rollback, not applied: restores the previous Cloudflare bridge target
-- by re-pointing the same function. Operator must confirm the prior URL/secret.
create or replace function public.zari_product_registration_mautic_bridge()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Replace the URL below with the previously verified Cloudflare bridge URL
  -- and secret source before applying this rollback.
  return NEW;
end;
$$;
