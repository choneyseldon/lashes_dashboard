-- =====================================================================
-- Lash Admin: database setup
-- Paste this whole file into Supabase > SQL Editor > New query > Run.
-- Safe to run once on a fresh project.
-- =====================================================================

-- ---------- Admin allowlist ----------
-- Only emails listed here can use the app, even if someone manages to sign up.
create table public.admins (
  email text primary key check (email = lower(email))
);

create or replace function public.is_admin()
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (
    select 1 from public.admins
    where email = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
$$;

-- ---------- Products (lash styles) ----------
create table public.products (
  id          bigint generated always as identity primary key,
  name        text not null check (length(trim(name)) > 0),
  description text,
  price       numeric(10,2) check (price is null or price >= 0),
  stock       integer not null default 0 check (stock >= 0),
  photo_path  text,
  created_at  timestamptz not null default now()
);

-- ---------- Orders ----------
create table public.orders (
  id             bigint generated always as identity primary key,
  customer_name  text not null check (length(trim(customer_name)) > 0),
  contact_number text not null check (length(trim(contact_number)) > 0),
  fulfillment    text not null check (fulfillment in ('pickup', 'delivery')),
  location       text,
  product_id     bigint not null references public.products(id) on delete restrict,
  quantity       integer not null check (quantity > 0),
  status         text not null default 'pending'
                 check (status in ('pending', 'ready', 'out_for_delivery')),
  notes          text,
  created_at     timestamptz not null default now(),
  constraint delivery_needs_location
    check (fulfillment = 'pickup' or length(trim(coalesce(location, ''))) > 0)
);

create index orders_product_id_idx on public.orders(product_id);

-- ---------- Row Level Security ----------
alter table public.admins   enable row level security;
alter table public.products enable row level security;
alter table public.orders   enable row level security;

create policy "admins read own row" on public.admins
  for select to authenticated
  using (email = lower(auth.jwt() ->> 'email'));

create policy "admins manage products" on public.products
  for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- Orders are read directly, but changed only through the functions below,
-- so stock is always kept in step with orders.
create policy "admins read orders" on public.orders
  for select to authenticated
  using (public.is_admin());

-- ---------- Order functions (keep stock in sync) ----------

-- New order: takes the quantity out of stock.
create or replace function public.place_order(
  p_customer_name  text,
  p_contact_number text,
  p_fulfillment    text,
  p_location       text,
  p_product_id     bigint,
  p_quantity       integer,
  p_notes          text default null
) returns public.orders
language plpgsql security definer
set search_path = public
as $$
declare
  v_order public.orders;
begin
  if not public.is_admin() then
    raise exception 'Not authorized';
  end if;

  update public.products
     set stock = stock - p_quantity
   where id = p_product_id and stock >= p_quantity;
  if not found then
    raise exception 'Not enough stock for this lash style';
  end if;

  insert into public.orders
    (customer_name, contact_number, fulfillment, location, product_id, quantity, notes)
  values
    (p_customer_name, p_contact_number, p_fulfillment, nullif(trim(p_location), ''),
     p_product_id, p_quantity, nullif(trim(p_notes), ''))
  returning * into v_order;

  return v_order;
end;
$$;

-- Edit an order: puts the old quantity back, then takes the new quantity out.
create or replace function public.update_order(
  p_id             bigint,
  p_customer_name  text,
  p_contact_number text,
  p_fulfillment    text,
  p_location       text,
  p_product_id     bigint,
  p_quantity       integer,
  p_status         text,
  p_notes          text default null
) returns public.orders
language plpgsql security definer
set search_path = public
as $$
declare
  v_old   public.orders;
  v_order public.orders;
begin
  if not public.is_admin() then
    raise exception 'Not authorized';
  end if;

  select * into v_old from public.orders where id = p_id for update;
  if not found then
    raise exception 'Order not found';
  end if;

  update public.products set stock = stock + v_old.quantity where id = v_old.product_id;

  update public.products
     set stock = stock - p_quantity
   where id = p_product_id and stock >= p_quantity;
  if not found then
    raise exception 'Not enough stock for this lash style';
  end if;

  update public.orders set
    customer_name  = p_customer_name,
    contact_number = p_contact_number,
    fulfillment    = p_fulfillment,
    location       = nullif(trim(p_location), ''),
    product_id     = p_product_id,
    quantity       = p_quantity,
    status         = p_status,
    notes          = nullif(trim(p_notes), '')
  where id = p_id
  returning * into v_order;

  return v_order;
end;
$$;

-- Change only the status (pending / ready / out for delivery).
create or replace function public.set_order_status(p_id bigint, p_status text)
returns void
language plpgsql security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'Not authorized';
  end if;
  update public.orders set status = p_status where id = p_id;
  if not found then
    raise exception 'Order not found';
  end if;
end;
$$;

-- Delivered / picked up: removes the order. Stock stays as it is (it was sold).
create or replace function public.complete_order(p_id bigint)
returns void
language plpgsql security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'Not authorized';
  end if;
  delete from public.orders where id = p_id;
  if not found then
    raise exception 'Order not found';
  end if;
end;
$$;

-- Cancelled: removes the order and puts the quantity back into stock.
create or replace function public.cancel_order(p_id bigint)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_old public.orders;
begin
  if not public.is_admin() then
    raise exception 'Not authorized';
  end if;
  delete from public.orders where id = p_id returning * into v_old;
  if not found then
    raise exception 'Order not found';
  end if;
  update public.products set stock = stock + v_old.quantity where id = v_old.product_id;
end;
$$;

revoke all on function public.place_order(text, text, text, text, bigint, integer, text) from public, anon;
revoke all on function public.update_order(bigint, text, text, text, text, bigint, integer, text, text) from public, anon;
revoke all on function public.set_order_status(bigint, text) from public, anon;
revoke all on function public.complete_order(bigint) from public, anon;
revoke all on function public.cancel_order(bigint) from public, anon;
grant execute on function public.place_order(text, text, text, text, bigint, integer, text) to authenticated;
grant execute on function public.update_order(bigint, text, text, text, text, bigint, integer, text, text) to authenticated;
grant execute on function public.set_order_status(bigint, text) to authenticated;
grant execute on function public.complete_order(bigint) to authenticated;
grant execute on function public.cancel_order(bigint) to authenticated;

-- ---------- Product photo storage ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('product-photos', 'product-photos', true, 5242880,
        array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

create policy "admins upload photos" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'product-photos' and public.is_admin());

create policy "admins update photos" on storage.objects
  for update to authenticated
  using (bucket_id = 'product-photos' and public.is_admin());

create policy "admins delete photos" on storage.objects
  for delete to authenticated
  using (bucket_id = 'product-photos' and public.is_admin());

-- ---------- Live updates between the two admins ----------
alter publication supabase_realtime add table public.products, public.orders;

