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
  new_confirmed timestamptz;
  old_confirmed timestamptz;
  stable_email text;
  stable_user_id uuid;
begin
  stable_user_id := NEW.id;
  stable_email := NEW.email;
  new_confirmed := coalesce(NEW.email_confirmed_at, NEW.confirmed_at);
  if TG_OP = 'UPDATE' then
    old_confirmed := coalesce(OLD.email_confirmed_at, OLD.confirmed_at);
  end if;

  select decrypted_secret into webhook_secret
  from vault.decrypted_secrets
  where name = 'zari_product_registration_mautic_bridge_secret'
  limit 1;

  if webhook_secret is null or btrim(webhook_secret) = '' then
    raise exception 'missing zari_product_registration_mautic_bridge_secret';
  end if;

  if new_confirmed is null then
    return NEW;
  end if;
  if TG_OP = 'UPDATE' and old_confirmed is not null then
    return NEW;
  end if;

  if stable_email is null or btrim(stable_email) = '' then
    return NEW;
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
      'record', jsonb_build_object(
        'id', stable_user_id,
        'email', stable_email,
        'email_confirmed_at', new_confirmed
      ),
      'old_record', case
        when TG_OP = 'UPDATE' then jsonb_build_object('email_confirmed_at', old_confirmed)
        else null
      end
    )
  );

  return NEW;
end;
$$;
