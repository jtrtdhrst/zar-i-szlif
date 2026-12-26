-- prepared, not applied: requires owner authorization and ZARI-726 cutover approval.
-- Switches the auth.users registration trigger from the public Cloudflare bridge to
-- the internal Product Host endpoint. pg_net is already installed; no extension is
-- enabled here and no scheduler is added. pg_net retries failed HTTP calls.
-- The shared secret is read from Supabase Vault (name below); never inline it.

create or replace function public.zari_product_registration_mautic_bridge()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  webhook_secret text;
begin
  select decrypted_secret into webhook_secret
  from vault.decrypted_secrets
  where name = 'zari_product_registration_mautic_bridge_secret'
  limit 1;

  perform net.http_post(
    url := 'http://zar-i-szlif-mcp-host:8080/api/registration/mautic',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'x-mautic-webhook-secret', coalesce(webhook_secret, '')
    ),
    body := jsonb_build_object(
      'type', TG_OP,
      'schema', 'auth',
      'table', 'users',
      'record', to_jsonb(NEW),
      'old_record', case when TG_OP = 'UPDATE' then to_jsonb(OLD) else null end
    )
  );

  return NEW;
end;
$$;

-- The trigger binding itself is operator-owned and is intentionally not recreated
-- here, so an already-installed trigger is not dropped by this prepared file.
