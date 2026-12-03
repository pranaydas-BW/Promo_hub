-- Brand -> Vendor list. A static lookup, NOT part of promo requests.
-- Two data columns only (brand, vendor). Run once in the Supabase SQL editor.

create table if not exists public.brand_vendors (
  brand_key  text primary key,            -- brand name with case/space/punctuation removed (matching key)
  brand      text not null,               -- brand as typed in the CSV
  vendor     text not null,
  updated_by text,
  updated_at timestamptz not null default now()
);

alter table public.brand_vendors enable row level security;

drop policy if exists brand_vendors_read   on public.brand_vendors;
drop policy if exists brand_vendors_insert on public.brand_vendors;
drop policy if exists brand_vendors_update on public.brand_vendors;

-- Anyone logged in with a Broadway account can read and upload. Nobody can delete from the app.
create policy brand_vendors_read   on public.brand_vendors for select to authenticated using (public.is_broadway_user());
create policy brand_vendors_insert on public.brand_vendors for insert to authenticated with check (public.is_broadway_user());
create policy brand_vendors_update on public.brand_vendors for update to authenticated using (public.is_broadway_user()) with check (public.is_broadway_user());
