-- prepared rollback, not applied: restores the previous Cloudflare bridge target.
-- Operator must confirm the prior Cloudflare URL/secret before applying.
-- The durable outbox table is intentionally retained to preserve captured events;
-- drop it only after all events are drained or archived.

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

  if webhook_secret is null or btrim(webhook_secret) = '' then
    raise exception 'missing zari_product_registration_mautic_bridge_secret';
  end if;

  perform net.http_post(
    url := 'https://mautic-bridge.zariszlif.pl/api/registration/mautic',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'x-mautic-webhook-secret', webhook_secret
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
