-- ============ Deals copy ============
-- Frequently queried fields as columns, full Zoho record in raw
create table public.deals (
  id                   text primary key,          -- Zoho deal id
  deal_name            text,
  stage                text,
  pipeline             text,
  forecast_category    text,
  probability          numeric,
  amount               numeric(14,2),
  expected_revenue     numeric(14,2),
  owner_id             text,
  owner_name           text,
  account_name         text,
  product_name         text,                     -- from Product_1
  lead_source          text,
  course_location      text,
  discount_type        text,
  closing_date         date,
  created_time         timestamptz,
  modified_time        timestamptz,
  deleted_at           timestamptz,              -- soft delete
  history_synced_stage text,                     -- option A: stage when Zoho history was last fetched
  history_synced_at    timestamptz,
  raw                  jsonb not null,
  synced_at            timestamptz not null default now()
);
create index on public.deals (stage)        where deleted_at is null;
create index on public.deals (owner_name)   where deleted_at is null;
create index on public.deals (created_time) where deleted_at is null;
create index on public.deals (closing_date) where deleted_at is null;

-- ============ Zoho stage history (option A; stays empty until enabled) ============
create table public.deal_stage_history (
  id           text primary key,                 -- Zoho stage history record id
  deal_id      text not null references public.deals(id) on delete cascade,
  stage        text,
  changed_at   timestamptz,
  amount       numeric(14,2),
  closing_date date,
  raw          jsonb not null
);
create index on public.deal_stage_history (deal_id);
create index on public.deal_stage_history (stage, changed_at);

-- ============ Stage changes observed by our own sync (option B) ============
create table public.deal_stage_events (
  id          bigserial primary key,
  deal_id     text not null references public.deals(id) on delete cascade,
  from_stage  text,
  to_stage    text,
  observed_at timestamptz not null,               -- Zoho Modified_Time at the change
  recorded_at timestamptz not null default now()
);
create index on public.deal_stage_events (deal_id);
create index on public.deal_stage_events (to_stage, observed_at);

create or replace function public.record_deal_stage_event()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    -- Record only recently created deals, so the initial historical load creates no events
    if new.stage is not null and new.created_time > now() - interval '1 day' then
      insert into deal_stage_events (deal_id, from_stage, to_stage, observed_at)
      values (new.id, null, new.stage, coalesce(new.modified_time, now()));
    end if;
  elsif new.stage is distinct from old.stage then
    insert into deal_stage_events (deal_id, from_stage, to_stage, observed_at)
    values (new.id, old.stage, new.stage, coalesce(new.modified_time, now()));
  end if;
  return new;
end $$;

create trigger deals_stage_change
after insert or update of stage on public.deals
for each row execute function public.record_deal_stage_event();

-- ============ Sync state and token cache ============
create table public.sync_state (
  job            text primary key,
  last_synced_at timestamptz,                    -- start time of last successful run
  last_run_at    timestamptz,
  last_status    text,
  last_error     text,
  last_result    jsonb
);
insert into public.sync_state (job) values ('deals'), ('stage_history');

create table public.zoho_token (
  id           int primary key default 1 check (id = 1),
  access_token text,
  expires_at   timestamptz,
  lease_until  timestamptz                       -- whoever holds the lease refreshes
);
insert into public.zoho_token (id) values (1);

-- ============ Lock down: RLS on, no policies, service role only ============
alter table public.deals              enable row level security;
alter table public.deal_stage_history enable row level security;
alter table public.deal_stage_events  enable row level security;
alter table public.sync_state         enable row level security;
alter table public.zoho_token         enable row level security;
revoke all on public.deals, public.deal_stage_history, public.deal_stage_events,
              public.sync_state, public.zoho_token
  from anon, authenticated;

-- ============ Functions ============
-- Atomically claim the token refresh lease; returns true if claimed, null otherwise
create or replace function public.claim_zoho_refresh_lease(p_seconds int default 30)
returns boolean language sql security definer set search_path = public as $$
  update zoho_token set lease_until = now() + make_interval(secs => p_seconds)
  where id = 1 and (lease_until is null or lease_until < now())
  returning true;
$$;

-- Full reconciliation: mark local deals that no longer exist in Zoho as deleted
create or replace function public.mark_missing_deals_deleted(p_ids text[])
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  update deals set deleted_at = now()
  where deleted_at is null and not (id = any(p_ids));
  get diagnostics n = row_count;
  return n;
end $$;

-- Option A: deals in closed stages whose Zoho stage history is missing or out of date
create or replace function public.deals_needing_history(p_stages text[], p_limit int)
returns table (id text, stage text)
language sql stable security definer set search_path = public as $$
  select d.id, d.stage from deals d
  where d.deleted_at is null
    and d.stage = any(p_stages)
    and d.history_synced_stage is distinct from d.stage
  order by d.modified_time desc
  limit p_limit;
$$;

-- ============ Milestones from both sources ============
-- Zoho stage history (option A) and our own events (option B); earliest time wins
create view public.deal_milestones with (security_invoker = true) as
with changes as (
  select deal_id, stage, changed_at as at from public.deal_stage_history
  union all
  select deal_id, to_stage, observed_at from public.deal_stage_events
)
select deal_id,
       min(at) filter (where stage in ('Invoiced (WON)', 'PAID (Closed)')) as won_at,
       min(at) filter (where stage = 'PAID (Closed)')                      as paid_at,
       min(at) filter (where stage = 'Lost')                               as lost_at
from changes
group by deal_id;
revoke all on public.deal_milestones from anon, authenticated;

-- ============ Functions callable only by the service role ============
revoke execute on all functions in schema public from public, anon, authenticated;
grant  execute on all functions in schema public to service_role;