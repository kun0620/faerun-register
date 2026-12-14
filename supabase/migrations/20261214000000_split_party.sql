-- Party bill split (party/index.html).
-- New tables only, all prefixed split_. Nothing existing is touched.
--
-- Access model: no login. RLS is on with no policies and every table privilege is
-- revoked from anon and authenticated, so the tables cannot be read or written
-- directly. The page talks to five SECURITY DEFINER functions:
--   create_party(data)                       -> id, edit_key (the key is returned once; only its hash is stored)
--   get_party(id)                            -> data, version, ticked transfers (anyone with the id)
--   check_edit_key(id, key)                  -> boolean
--   save_party(id, key, data, version)       -> new version; raises forbidden / version_conflict
--   set_transfer_done(id, transfer_key, done)-> anyone with the id can tick or untick
-- "Transferred" ticks live in their own table so a friend ticking never collides with
-- the owner saving. Transfer keys carry the amount ("from>to:satang"), so a tick on a
-- transfer whose amount later changes simply stops matching.

-- pgcrypto is already installed in the extensions schema on this project.
create extension if not exists pgcrypto with schema extensions;

create table public.split_parties (
  id            text primary key check (id ~ '^[A-Za-z0-9_-]{22}$'),
  edit_key_hash text not null,
  data          jsonb not null default '{}'::jsonb check (jsonb_typeof(data) = 'object'),
  version       integer not null default 1,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint split_parties_data_size check (octet_length(data::text) <= 65536)
);

create table public.split_transfers (
  party_id     text not null references public.split_parties(id) on delete cascade,
  transfer_key text not null check (char_length(transfer_key) between 1 and 120),
  updated_at   timestamptz not null default now(),
  primary key (party_id, transfer_key)
);

comment on table public.split_parties is 'Party bill split: one row per party. Read and written only through the split RPCs.';
comment on table public.split_transfers is 'Party bill split: transfers ticked as done. A row means done; no row means not done.';

alter table public.split_parties enable row level security;
alter table public.split_transfers enable row level security;
-- No policies on purpose: direct table access is closed to every API role.
revoke all on table public.split_parties, public.split_transfers from public, anon, authenticated;

-- URL-safe random token: n random bytes as base64url without padding.
create function public.split_token(n integer)
returns text
language sql
volatile
set search_path = ''
as $$
  select rtrim(translate(encode(extensions.gen_random_bytes(n), 'base64'), '+/', '-_'), '=')
$$;

create function public.split_hash(key text)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(extensions.digest(convert_to(coalesce(key, ''), 'UTF8'), 'sha256'), 'hex')
$$;

revoke all on function public.split_token(integer), public.split_hash(text) from public, anon, authenticated;

-- create_party: new id (16 random bytes, 22 chars) and edit key (24 bytes, 32 chars).
create function public.create_party(p_data jsonb default '{}'::jsonb)
returns table (id text, edit_key text)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_id  text := public.split_token(16);
  v_key text := public.split_token(24);
begin
  if p_data is null or jsonb_typeof(p_data) <> 'object' then
    raise exception 'bad_data' using errcode = '22023';
  end if;
  -- checked here, not left to the table constraint, whose error would echo the row (hash included) back to the caller
  if octet_length(p_data::text) > 65536 then
    raise exception 'too_large' using errcode = 'P0001';
  end if;
  insert into public.split_parties (id, edit_key_hash, data)
  values (v_id, public.split_hash(v_key), p_data);
  return query select v_id, v_key;
end
$$;

-- get_party: null when the id does not exist.
create function public.get_party(p_id text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p.id,
    'data', p.data,
    'version', p.version,
    'updated_at', p.updated_at,
    'done', coalesce((select jsonb_object_agg(t.transfer_key, true)
                      from public.split_transfers t where t.party_id = p.id), '{}'::jsonb))
  from public.split_parties p
  where p.id = p_id
$$;

create function public.check_edit_key(p_id text, p_key text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.split_parties
    where id = p_id and edit_key_hash = public.split_hash(p_key))
$$;

-- save_party: optimistic locking. Writes only when the caller's version is current;
-- otherwise raises version_conflict and changes nothing.
create function public.save_party(p_id text, p_key text, p_data jsonb, p_version integer)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_row public.split_parties%rowtype;
begin
  if p_data is null or jsonb_typeof(p_data) <> 'object' then
    raise exception 'bad_data' using errcode = '22023';
  end if;
  -- checked here, not left to the table constraint, whose error would echo the row (hash included) back to the caller
  if octet_length(p_data::text) > 65536 then
    raise exception 'too_large' using errcode = 'P0001';
  end if;
  select * into v_row from public.split_parties where id = p_id for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if v_row.edit_key_hash <> public.split_hash(p_key) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if v_row.version <> p_version then
    raise exception 'version_conflict' using errcode = 'P0001',
      detail = format('current version is %s', v_row.version);
  end if;
  update public.split_parties
     set data = p_data, version = v_row.version + 1, updated_at = now()
   where id = p_id;
  return v_row.version + 1;
end
$$;

-- set_transfer_done: open to anyone holding the party id, capped at 200 ticks per party.
create function public.set_transfer_done(p_id text, p_transfer_key text, p_done boolean)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform 1 from public.split_parties where id = p_id;
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if p_transfer_key is null or char_length(p_transfer_key) not between 1 and 120 then
    raise exception 'bad_transfer_key' using errcode = '22023';
  end if;
  if p_done then
    if (select count(*) from public.split_transfers where party_id = p_id) >= 200 then
      raise exception 'too_many_transfers' using errcode = 'P0001';
    end if;
    insert into public.split_transfers (party_id, transfer_key)
    values (p_id, p_transfer_key)
    on conflict (party_id, transfer_key) do update set updated_at = now();
  else
    delete from public.split_transfers where party_id = p_id and transfer_key = p_transfer_key;
  end if;
  return p_done;
end
$$;

revoke all on function
  public.create_party(jsonb),
  public.get_party(text),
  public.check_edit_key(text, text),
  public.save_party(text, text, jsonb, integer),
  public.set_transfer_done(text, text, boolean)
from public;
grant execute on function
  public.create_party(jsonb),
  public.get_party(text),
  public.check_edit_key(text, text),
  public.save_party(text, text, jsonb, integer),
  public.set_transfer_done(text, text, boolean)
to anon, authenticated;
