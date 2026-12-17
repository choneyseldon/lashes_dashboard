-- =====================================================================
-- Update 2: several lash styles per order, status tabs, sales history.
-- Keeps all existing data. Safe to run more than once.
-- Run in Supabase > SQL Editor > New query > Run.
-- =====================================================================
begin;

-- ---------- 1. Order lines (one row per lash style in an order) ----------
create table if not exists public.order_items (
  id           bigint generated always as identity primary key,
  order_id     bigint not null references public.orders(id) on delete cascade,
  product_id   bigint references public.products(id) on delete set null,
  product_name text not null,                 -- kept so history survives a deleted style
  quantity     integer not null check (quantity > 0),
  unit_price   numeric(10,2) check (unit_price is null or unit_price >= 0)
);
create index if not exists order_items_order_id_idx   on public.order_items(order_id);
create index if not exists order_items_product_id_idx on public.order_items(product_id);

-- Move each existing order's single style into order_items, then drop the old columns.
do $$
begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'orders' and column_name = 'product_id') then
    insert into public.order_items (order_id, product_id, product_name, quantity, unit_price)
    select o.id, o.product_id, p.name, o.quantity, p.price
    from public.orders o
    join public.products p on p.id = o.product_id;

    alter table public.orders drop column product_id, drop column quantity;
  end if;
end $$;

-- ---------- 2. Statuses ----------
-- Delivery: pending -> ready -> out_for_delivery -> completed
-- Pickup:   pending -> ready_for_pickup -> completed
alter table public.orders add column if not exists completed_at timestamptz;
alter table public.orders drop constraint if exists orders_status_check;
alter table public.orders drop constraint if exists orders_status_valid;
alter table public.orders drop constraint if exists orders_completed_at_valid;

update public.orders set status = 'ready_for_pickup'
 where fulfillment = 'pickup' and status in ('ready', 'out_for_delivery');

alter table public.orders add constraint orders_status_valid check (
  (fulfillment = 'pickup'   and status in ('pending', 'ready_for_pickup', 'completed')) or
  (fulfillment = 'delivery' and status in ('pending', 'ready', 'out_for_delivery', 'completed'))
);
alter table public.orders add constraint orders_completed_at_valid
  check ((status = 'completed') = (completed_at is not null));

create index if not exists orders_status_idx on public.orders(status, completed_at);

-- ---------- 3. Security for order_items ----------
alter table public.order_items enable row level security;
drop policy if exists "admins read order items" on public.order_items;
create policy "admins read order items" on public.order_items
  for select to authenticated using (public.is_admin());

-- A style can't be deleted while it is in an open order (history is fine).
create or replace function public.guard_product_delete()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from public.order_items i
             join public.orders o on o.id = i.order_id
             where i.product_id = old.id and o.status <> 'completed') then
    raise exception 'This lash style is in an open order. Finish or cancel that order first.'
      using errcode = '23503';
  end if;
  return old;
end $$;
drop trigger if exists products_delete_guard on public.products;
create trigger products_delete_guard before delete on public.products
  for each row execute function public.guard_product_delete();

-- ---------- 4. Order functions ----------
drop function if exists public.place_order(text, text, text, text, bigint, integer, text);
drop function if exists public.update_order(bigint, text, text, text, text, bigint, integer, text, text);

-- Internal: takes stock for each line and records it. p_items = [{"product_id":1,"quantity":2}, ...]
create or replace function public._add_order_items(p_order_id bigint, p_items jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  r      record;
  v_prod public.products;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Add at least one lash style to the order';
  end if;

  for r in
    select (e ->> 'product_id')::bigint as product_id, sum((e ->> 'quantity')::int) as quantity
    from jsonb_array_elements(p_items) e
    group by 1 order by 1
  loop
    if r.product_id is null then
      raise exception 'Choose a lash style for every line';
    end if;
    if r.quantity is null or r.quantity <= 0 then
      raise exception 'Quantity must be at least 1';
    end if;

    update public.products set stock = stock - r.quantity
     where id = r.product_id and stock >= r.quantity
    returning * into v_prod;

    if not found then
      select * into v_prod from public.products where id = r.product_id;
      if not found then
        raise exception 'A lash style in this order no longer exists';
      end if;
      raise exception 'Not enough stock for "%" (only % left)', v_prod.name, v_prod.stock;
    end if;

    insert into public.order_items (order_id, product_id, product_name, quantity, unit_price)
    values (p_order_id, v_prod.id, v_prod.name, r.quantity::int, v_prod.price);
  end loop;
end $$;

-- Internal: puts an order's stock back and removes its lines.
create or replace function public._restore_order_items(p_order_id bigint)
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.products p set stock = p.stock + i.qty
    from (select product_id, sum(quantity) as qty from public.order_items
          where order_id = p_order_id and product_id is not null group by product_id) i
   where p.id = i.product_id;
  delete from public.order_items where order_id = p_order_id;
end $$;

-- Internal: fixes a status that doesn't fit the pickup/delivery choice.
create or replace function public._fit_status(p_fulfillment text, p_status text)
returns text language sql immutable as $$
  select case
    when p_fulfillment = 'pickup'   and p_status in ('ready', 'out_for_delivery') then 'ready_for_pickup'
    when p_fulfillment = 'delivery' and p_status = 'ready_for_pickup'            then 'ready'
    else coalesce(p_status, 'pending')
  end
$$;

create or replace function public.place_order(
  p_customer_name  text,
  p_contact_number text,
  p_fulfillment    text,
  p_location       text,
  p_notes          text,
  p_items          jsonb
) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  v_id bigint;
begin
  if not public.is_admin() then raise exception 'Not authorized'; end if;

  insert into public.orders (customer_name, contact_number, fulfillment, location, notes)
  values (trim(p_customer_name), trim(p_contact_number), p_fulfillment,
          nullif(trim(p_location), ''), nullif(trim(p_notes), ''))
  returning id into v_id;

  perform public._add_order_items(v_id, p_items);
  return v_id;
end $$;

create or replace function public.update_order(
  p_id             bigint,
  p_customer_name  text,
  p_contact_number text,
  p_fulfillment    text,
  p_location       text,
  p_notes          text,
  p_status         text,
  p_items          jsonb
) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_old public.orders;
begin
  if not public.is_admin() then raise exception 'Not authorized'; end if;
  if p_status = 'completed' then raise exception 'Use Delivered / Picked up to complete an order'; end if;

  select * into v_old from public.orders where id = p_id for update;
  if not found then raise exception 'Order not found'; end if;
  if v_old.status = 'completed' then raise exception 'Completed orders cannot be edited'; end if;

  perform public._restore_order_items(p_id);

  update public.orders set
    customer_name  = trim(p_customer_name),
    contact_number = trim(p_contact_number),
    fulfillment    = p_fulfillment,
    location       = nullif(trim(p_location), ''),
    notes          = nullif(trim(p_notes), ''),
    status         = public._fit_status(p_fulfillment, p_status)
  where id = p_id;

  perform public._add_order_items(p_id, p_items);
end $$;

create or replace function public.set_order_status(p_id bigint, p_status text)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_old public.orders;
begin
  if not public.is_admin() then raise exception 'Not authorized'; end if;
  if p_status = 'completed' then raise exception 'Use Delivered / Picked up to complete an order'; end if;

  select * into v_old from public.orders where id = p_id for update;
  if not found then raise exception 'Order not found'; end if;
  if v_old.status = 'completed' then raise exception 'This order is already completed'; end if;

  update public.orders set status = p_status where id = p_id;
end $$;

-- Delivered / picked up: kept as sales history, hidden from the order tabs.
create or replace function public.complete_order(p_id bigint)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Not authorized'; end if;
  update public.orders set status = 'completed', completed_at = now()
   where id = p_id and status <> 'completed';
  if not found then raise exception 'Order not found or already completed'; end if;
end $$;

-- Cancelled: stock goes back, order is removed.
create or replace function public.cancel_order(p_id bigint)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_old public.orders;
begin
  if not public.is_admin() then raise exception 'Not authorized'; end if;
  select * into v_old from public.orders where id = p_id for update;
  if not found then raise exception 'Order not found'; end if;
  if v_old.status = 'completed' then raise exception 'Completed orders cannot be cancelled'; end if;

  perform public._restore_order_items(p_id);
  delete from public.orders where id = p_id;
end $$;

-- ---------- 5. Dashboard numbers ----------
create or replace function public.dashboard_stats(p_tz text default 'UTC')
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_tz    text := p_tz;
  v_today date;
  v_out   jsonb;
begin
  if not public.is_admin() then raise exception 'Not authorized'; end if;
  begin
    perform now() at time zone v_tz;
  exception when others then
    v_tz := 'UTC';
  end;
  v_today := (now() at time zone v_tz)::date;

  with sales as (
    select o.id as order_id,
           (o.completed_at at time zone v_tz) as ts,
           i.product_id, i.product_name, i.quantity,
           coalesce(i.unit_price, 0) * i.quantity as amount
    from public.orders o
    join public.order_items i on i.order_id = o.id
    where o.status = 'completed'
  ),
  period as (
    select p.key,
           count(distinct s.order_id)   as orders,
           coalesce(sum(s.quantity), 0) as items,
           coalesce(sum(s.amount), 0)   as revenue
    from (values ('today', v_today::timestamp),
                 ('week',  date_trunc('week',  v_today::timestamp)),
                 ('month', date_trunc('month', v_today::timestamp)),
                 ('all',   '-infinity'::timestamp)) as p(key, since)
    left join sales s on s.ts >= p.since
    group by p.key
  ),
  daily as (
    select d::date as day, coalesce(sum(s.amount), 0) as revenue, coalesce(sum(s.quantity), 0) as items
    from generate_series(v_today - 13, v_today, interval '1 day') d
    left join sales s on s.ts::date = d::date
    group by d order by d
  ),
  top as (
    select max(product_id) as product_id, product_name, sum(quantity) as items, sum(amount) as revenue
    from sales where ts >= v_today - 29
    group by product_name order by sum(quantity) desc, product_name limit 5
  ),
  recent as (
    select o.id, o.customer_name, o.fulfillment, o.completed_at,
           (select jsonb_agg(jsonb_build_object('name', i.product_name, 'quantity', i.quantity) order by i.id)
              from public.order_items i where i.order_id = o.id) as items,
           (select coalesce(sum(coalesce(i.unit_price, 0) * i.quantity), 0)
              from public.order_items i where i.order_id = o.id) as total
    from public.orders o
    where o.status = 'completed'
    order by o.completed_at desc limit 8
  )
  select jsonb_build_object(
    'periods', (select jsonb_object_agg(key, jsonb_build_object('orders', orders, 'items', items, 'revenue', revenue)) from period),
    'daily',   (select coalesce(jsonb_agg(jsonb_build_object('day', day, 'revenue', revenue, 'items', items) order by day), '[]') from daily),
    'top',     (select coalesce(jsonb_agg(jsonb_build_object('product_id', product_id, 'name', product_name, 'items', items, 'revenue', revenue)), '[]') from top),
    'recent',  (select coalesce(jsonb_agg(to_jsonb(r) order by r.completed_at desc), '[]') from recent r)
  ) into v_out;

  return v_out;
end $$;

-- ---------- 6. Permissions ----------
revoke all on function public._add_order_items(bigint, jsonb)  from public, anon, authenticated;
revoke all on function public._restore_order_items(bigint)    from public, anon, authenticated;
revoke all on function public.guard_product_delete()          from public, anon, authenticated;
revoke all on function public.place_order(text, text, text, text, text, jsonb)                 from public, anon;
revoke all on function public.update_order(bigint, text, text, text, text, text, text, jsonb)  from public, anon;
revoke all on function public.set_order_status(bigint, text) from public, anon;
revoke all on function public.complete_order(bigint)         from public, anon;
revoke all on function public.cancel_order(bigint)           from public, anon;
revoke all on function public.dashboard_stats(text)          from public, anon;
grant execute on function public.place_order(text, text, text, text, text, jsonb)                to authenticated;
grant execute on function public.update_order(bigint, text, text, text, text, text, text, jsonb) to authenticated;
grant execute on function public.set_order_status(bigint, text) to authenticated;
grant execute on function public.complete_order(bigint)         to authenticated;
grant execute on function public.cancel_order(bigint)           to authenticated;
grant execute on function public.dashboard_stats(text)          to authenticated;

-- ---------- 7. Live updates ----------
do $$
begin
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'order_items') then
    alter publication supabase_realtime add table public.order_items;
  end if;
end $$;

commit;
