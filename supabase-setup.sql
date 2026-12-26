-- chorus: diário de álbuns por conta (mesmo projeto Supabase do CENA, tabelas próprias)
create table if not exists public.chorus_diary (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  album_id text not null,
  album_name text not null default '',
  artist_name text not null default '',
  cover_url text not null default '',
  release_year int,
  rating numeric(3,1) check (rating is null or (rating >= 0.5 and rating <= 10)),
  review text not null default '',
  favorite boolean not null default false,
  listened_at date not null default current_date,
  created_at timestamptz not null default now(),
  unique (user_id, album_id, listened_at)
);
create table if not exists public.chorus_want (
  user_id uuid not null references auth.users(id) on delete cascade,
  album_id text not null,
  album_name text not null default '',
  artist_name text not null default '',
  cover_url text not null default '',
  release_year int,
  created_at timestamptz not null default now(),
  primary key (user_id, album_id)
);
create table if not exists public.chorus_dismissed (
  user_id uuid not null references auth.users(id) on delete cascade,
  album_id text not null,
  created_at timestamptz not null default now(),
  primary key (user_id, album_id)
);
create table if not exists public.chorus_profile (
  user_id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default '',
  spotify_id text not null default '',
  taste jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.chorus_diary enable row level security;
alter table public.chorus_want enable row level security;
alter table public.chorus_dismissed enable row level security;
alter table public.chorus_profile enable row level security;
do $$
declare t text;
begin
  foreach t in array array['chorus_diary','chorus_want','chorus_dismissed','chorus_profile'] loop
    execute format('drop policy if exists %I on public.%I', t||'_dono', t);
    execute format('create policy %I on public.%I for all to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id)', t||'_dono', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end $$;
