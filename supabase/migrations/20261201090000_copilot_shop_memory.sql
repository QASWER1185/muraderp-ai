begin;

create table if not exists public.copilot_memories (
    id uuid primary key default gen_random_uuid(),
    organization_id uuid not null references public.organizations(id),
    branch_id uuid not null references public.branches(id),
    category text not null,
    key text not null check (length(key) between 1 and 200),
    value text not null check (length(value) between 1 and 2000),
    evidence text not null check (length(evidence) between 1 and 4000),
    verified_by uuid not null references auth.users(id),
    updated_at timestamptz not null default now(),
    unique (organization_id, branch_id, category, key)
);

alter table public.copilot_memories
    add column if not exists source text not null default 'legacy',
    add column if not exists created_at timestamptz;
update public.copilot_memories set created_at = updated_at where created_at is null;
alter table public.copilot_memories
    alter column created_at set default now(),
    alter column created_at set not null,
    drop constraint if exists copilot_memories_category_check;
alter table public.copilot_memories add constraint copilot_memories_category_check
    check (category in ('shorthand', 'brand_rule', 'customer_pref', 'lesson', 'rule'));

alter table public.copilot_memories enable row level security;
revoke all on public.copilot_memories from public, anon, authenticated;
grant select, insert, update, delete on public.copilot_memories to service_role;

commit;
