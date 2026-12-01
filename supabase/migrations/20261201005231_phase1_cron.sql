-- Scheduled sync jobs. Secrets are read from Vault at run time (cron_secret, sync_deals_url),
-- which must be created manually in the SQL Editor; they are never stored in migrations.

-- Incremental sync every 15 minutes
select cron.schedule('sync-deals-incremental', '*/15 * * * *', $$
  select net.http_post(
    url     := (select decrypted_secret from vault.decrypted_secrets where name = 'sync_deals_url') || '?mode=incremental',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')),
    body    := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
$$);

-- Full reconciliation daily at 02:00 Perth (18:00 UTC)
select cron.schedule('sync-deals-full', '0 18 * * *', $$
  select net.http_post(
    url     := (select decrypted_secret from vault.decrypted_secrets where name = 'sync_deals_url') || '?mode=full',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')),
    body    := '{}'::jsonb,
    timeout_milliseconds := 300000
  );
$$);
