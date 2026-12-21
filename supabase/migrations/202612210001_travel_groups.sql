-- Run the entire file once in Supabase SQL Editor. Never merge into existing objects.
begin;
set local lock_timeout = '5s';
set local search_path = '';
do $check$
begin
 if to_regclass('public.travel_groups') is not null
    or to_regclass('public.travel_group_members') is not null
    or to_regclass('public.travel_group_events') is not null
    or exists (select 1 from pg_catalog.pg_proc
               where pronamespace='public'::regnamespace and proname='travel_group_v1')
 then
   raise exception 'TRAVELOG_ALREADY_EXISTS: travel group objects detected. Installation stopped without changes.';
 end if;
 -- Resolve dependencies and UUID comparisons without reading application rows.
 perform p.display_name from public.profiles p where false and p.id=auth.uid();
 perform 1 from public.friendships f where false and f.user_id=auth.uid()
   and f.friend_id=auth.uid() and f.status='accepted';
 perform x.title from public.guides x join public.guide_purchases b on b.guide_id=x.id
   where false and b.buyer_id=auth.uid() and x.id=null::uuid;
 perform auth.jwt()->>'is_anonymous' where false;
end $check$;

-- Profile removal must not be blocked by travel history. A group with no
-- leader is hidden by the list join and rejected by the RPC's boss check.
create table public.travel_groups (
 id uuid primary key default gen_random_uuid(),
 leader uuid references public.profiles(id) on delete set null,
 name text not null check(length(trim(name)) between 1 and 60),
 cover text check(length(cover)<=12),
 description text check(length(description)<=500),
 starts date not null, ends date not null check(ends>=starts),
 deleted_at timestamptz
);
create table public.travel_group_members (
 gid uuid references public.travel_groups(id), uid uuid references public.profiles(id) on delete cascade,
 state text not null check(state in ('invited','accepted','declined','removed')),
 location_sharing_enabled boolean not null default false,
 location_sharing_expires_at timestamptz,
 primary key(gid,uid)
);
create index on public.travel_group_members(uid,state);
-- Typed timeline. Arrival is unique per meeting and member.
create table public.travel_group_events (
 id uuid primary key default gen_random_uuid(),
 gid uuid not null references public.travel_groups(id),
 sender uuid references public.profiles(id) on delete set null,
 kind text not null check(kind in ('chat','system','meeting','schedule','arrival','guide')),
 created_at timestamptz not null default clock_timestamp(),
 body text not null check(length(trim(body)) between 1 and 1500),
 at_time timestamptz, place text check(length(place)<=150),
 address text check(length(address)<=250), memo text check(length(memo)<=500),
 lat float8 check(lat between -90 and 90), lng float8 check(lng between -180 and 180),
 meeting uuid references public.travel_group_events(id),
 guide uuid,
 unique(gid,guide), unique(meeting,sender)
);
create index on public.travel_group_events(gid,created_at);
create index on public.travel_groups(leader);
create index on public.travel_group_events(sender);
alter table public.travel_groups enable row level security;
alter table public.travel_group_members enable row level security;
alter table public.travel_group_events enable row level security;
-- No direct client policies. Only the scoped RPC below can read or write.
revoke all on public.travel_groups, public.travel_group_members, public.travel_group_events from public, anon, authenticated;

create function public.travel_group_v1(op text, payload jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 me uuid := auth.uid();
 g uuid := (payload->>'gid')::uuid;
 target uuid;
 boss uuid;
 item uuid := (payload->>'id')::uuid;
 title text := trim(payload->>'body');
 moment timestamptz := (payload->>'at_time')::timestamptz;
begin
 -- Supabase anonymous sign-ins also use the authenticated role.
 if me is null or auth.jwt()->>'is_anonymous' = 'true' then raise exception 'AUTH'; end if;
 if op='list' then
   return coalesce((select jsonb_agg(jsonb_build_object('id',t.id,'name',t.name,'leader',t.leader,
     'host',p.display_name,'state',m.state,'starts',t.starts,'ends',t.ends,'cover',t.cover,
     'description',case when m.state='accepted' then t.description end,
     'count',(select count(*) from public.travel_group_members a where a.gid=t.id and a.state='accepted'),
     'meetings',case when m.state='accepted' then
       (select jsonb_agg(e order by e.at_time) from public.travel_group_events e
        where e.gid=t.id and e.kind='meeting' and e.at_time>=now()) end)
     order by t.starts) from public.travel_groups t join public.travel_group_members m on t.id=m.gid
     join public.profiles p on p.id=t.leader
     where m.uid=me and m.state in ('accepted','invited') and t.deleted_at is null),'[]');
 end if;
 if op='create' then
   insert into public.travel_groups(leader,name,cover,description,starts,ends)
   values(me,title,payload->>'cover',payload->>'description',(payload->>'starts')::date,(payload->>'ends')::date)
   returning id into g;
   insert into public.travel_group_members(gid,uid,state) values(g,me,'accepted');
 end if;
 select leader into boss from public.travel_groups where id=g and deleted_at is null for update;
 if boss is null then raise exception 'DENIED'; end if;
 if op in ('accepted','declined') then
   update public.travel_group_members set state=op where gid=g and uid=me and state='invited';
   if not found then raise exception 'DENIED'; end if;
   return to_jsonb(g);
 end if;
 if not exists(select 1 from public.travel_group_members where gid=g and uid=me and state='accepted')
   or (op in ('invite','remove','delete','meeting','schedule') and boss<>me)
 then raise exception 'DENIED'; end if;
 if op='detail' then
   return jsonb_build_object('members',(select jsonb_agg(jsonb_build_object('uid',m.uid,'name',p.display_name,'state',m.state))
     from public.travel_group_members m join public.profiles p on p.id=m.uid
     where m.gid=g and (m.state='accepted' or (boss=me and m.state='invited'))),
     'events',(select coalesce(jsonb_agg(e order by created_at),'[]') from public.travel_group_events e where e.gid=g),
     'owned',(select coalesce(jsonb_agg(b.guide_id),'[]') from public.guide_purchases b where b.buyer_id=me));
 elsif op in ('create','invite') then
   for target in select value::uuid from jsonb_array_elements_text(payload->'friends') loop
     if target=me or not exists(select 1 from public.friendships f where f.status='accepted'
       and ((f.user_id=me and f.friend_id=target) or (f.user_id=target and f.friend_id=me)))
     then raise exception 'FRIENDS_ONLY'; end if;
     insert into public.travel_group_members as m(gid,uid,state) values(g,target,'invited')
     on conflict(gid,uid) do update set state='invited' where m.state in ('removed','declined');
   end loop;
 elsif op='delete' then
   update public.travel_groups set deleted_at=now() where id=g;
 elsif op in ('remove','leave') then
   target:=case when op='leave' then me else item end;
   update public.travel_group_members set state='removed' where gid=g and uid=target and uid<>boss;
   if not found then raise exception 'DENIED'; end if;
 elsif op='chat' then
   insert into public.travel_group_events(gid,sender,kind,body) values(g,me,op,title);
 elsif op in ('meeting','schedule') then
   if moment is null or coalesce(trim(payload->>'place'),'')='' or
     (op='meeting' and (payload->>'lat' is null or payload->>'lng' is null)) then raise exception 'PLACE'; end if;
   if item is null then
     insert into public.travel_group_events(gid,sender,kind,body) values(g,me,op,title) returning id into item;
   end if;
   update public.travel_group_events set body=title,at_time=moment,place=payload->>'place',
     address=payload->>'address',memo=payload->>'memo',lat=(payload->>'lat')::float8,lng=(payload->>'lng')::float8
     where id=item and gid=g and kind=op;
   if not found then raise exception 'DENIED'; end if;
   insert into public.travel_group_events(gid,sender,kind,body) values(g,me,'system',
     (case when op='meeting' then '모임' else '일정' end)||' 저장 · '||(payload->>'place'));
 elsif op='arrival' and title in ('이동중','도착','늦어요') and exists(
   select 1 from public.travel_group_events where gid=g and id=item and kind='meeting') then
   insert into public.travel_group_events(gid,sender,kind,body,meeting) values(g,me,op,title,item)
   on conflict(meeting,sender) do update set body=excluded.body,created_at=clock_timestamp();
 elsif op='guide' then
   insert into public.travel_group_events(gid,sender,kind,body,guide)
   select g,me,op,x.title,x.id from public.guides x join public.guide_purchases b on b.guide_id=x.id
     where x.id=item and b.buyer_id=me on conflict(gid,guide) do nothing;
   if not found then raise exception 'GUIDE'; end if;
 else raise exception 'DENIED';
 end if;
 return to_jsonb(g);
end $$;
revoke all on function public.travel_group_v1(text,jsonb) from public,anon;
grant execute on function public.travel_group_v1(text,jsonb) to authenticated;

-- Abort if inherited grants would defeat the RPC-only boundary.
do $verify$
declare
 rel regclass;
begin
 foreach rel in array array['public.travel_groups'::regclass,
                            'public.travel_group_members'::regclass,
                            'public.travel_group_events'::regclass] loop
   if not (select relrowsecurity from pg_catalog.pg_class where oid=rel)
      or has_table_privilege('anon',rel,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      or has_table_privilege('authenticated',rel,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
   then raise exception 'TRAVELOG_UNSAFE_TABLE_ACCESS: %',rel; end if;
 end loop;
 if has_function_privilege('anon','public.travel_group_v1(text,jsonb)','EXECUTE')
    or not has_function_privilege('authenticated','public.travel_group_v1(text,jsonb)','EXECUTE')
 then raise exception 'TRAVELOG_UNSAFE_RPC_ACCESS'; end if;
end $verify$;
commit;
