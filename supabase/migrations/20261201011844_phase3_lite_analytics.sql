-- Stage classification for this org (custom stage names).
-- If this mapping changes, run: update deals set stage = stage; to recompute the generated column.
create or replace function public.deal_status(p_stage text)
returns text language sql immutable as $$
  select case
    when p_stage in ('Quoting', 'Quoted', 'Quote Accepted', 'Stage 2 - Quotation') then 'open'
    when p_stage in ('Invoiced (WON)', 'PAID (Closed)')                         then 'won'
    when p_stage = 'Lost'                                                       then 'lost'
    when p_stage = 'Stage 3 - Close'                                            then 'legacy'  -- meaning unconfirmed
    else 'other'
  end
$$;

alter table public.deals
  add column status text generated always as (public.deal_status(stage)) stored;
create index on public.deals (status) where deleted_at is null;

-- Counts and amounts, optionally grouped and filtered. Only whitelisted expressions reach the SQL.
create or replace function public.aggregate_deals(
  p_group_by    text   default 'none',
  p_status      text   default 'all',
  p_stages      text[] default null,
  p_owner       text   default null,
  p_product     text   default null,
  p_lead_source text   default null,
  p_date_field  text   default 'created',
  p_from        date   default null,
  p_to          date   default null
) returns table (group_key text, deal_count bigint, total_amount numeric, avg_amount numeric)
language plpgsql stable security definer set search_path = public as $$
declare
  group_expr text;
  date_expr  text;
begin
  group_expr := case p_group_by
    when 'none'          then $e$'all'$e$
    when 'status'        then 'status'
    when 'stage'         then 'stage'
    when 'owner'         then 'owner_name'
    when 'product'       then 'product_name'
    when 'lead_source'   then 'lead_source'
    when 'pipeline'      then 'pipeline'
    when 'discount_type' then 'discount_type'
    when 'customer_type' then $e$case when account_name is not null then 'company' else 'individual' end$e$
    when 'created_month' then $e$to_char(created_time at time zone 'Australia/Perth', 'YYYY-MM')$e$
    when 'created_year'  then $e$to_char(created_time at time zone 'Australia/Perth', 'YYYY')$e$
    when 'closing_month' then $e$to_char(closing_date, 'YYYY-MM')$e$
  end;
  date_expr := case p_date_field
    when 'created' then $e$(created_time at time zone 'Australia/Perth')::date$e$
    when 'closing' then 'closing_date'
  end;
  if group_expr is null then raise exception 'invalid group_by: %', p_group_by; end if;
  if date_expr  is null then raise exception 'invalid date_field: %', p_date_field; end if;
  if p_status not in ('all', 'open', 'won', 'lost', 'legacy') then
    raise exception 'invalid status: %', p_status;
  end if;

  return query execute format($q$
    select coalesce((%1$s)::text, '(not set)'),
           count(*)::bigint,
           coalesce(sum(amount), 0)::numeric,
           round(avg(amount), 2)::numeric
    from deals
    where deleted_at is null
      and ($1 = 'all' or status = $1)
      and ($2::text[] is null or stage = any($2))
      and ($3::text is null or owner_name   ilike '%%' || $3 || '%%')
      and ($4::text is null or product_name ilike '%%' || $4 || '%%')
      and ($5::text is null or lead_source = $5)
      and ($6::date is null or %2$s >= $6)
      and ($7::date is null or %2$s <= $7)
    group by 1
    order by 3 desc
    limit 100
  $q$, group_expr, date_expr)
  using p_status, p_stages, p_owner, p_product, p_lead_source, p_from, p_to;
end $$;

-- Current open pipeline by stage
create or replace function public.pipeline_snapshot()
returns table (stage text, deal_count bigint, total_amount numeric, weighted_amount numeric)
language sql stable security definer set search_path = public as $$
  select d.stage,
         count(*),
         coalesce(sum(d.amount), 0),
         round(coalesce(sum(d.amount * coalesce(d.probability, 0) / 100), 0), 2)
  from deals d
  where d.deleted_at is null and d.status = 'open'
  group by d.stage
  order by 3 desc;
$$;

revoke execute on all functions in schema public from public, anon, authenticated;
grant  execute on all functions in schema public to service_role;