begin;

insert into public.copilot_memories
    (organization_id, branch_id, category, key, value, evidence, source, verified_by)
select o.id, b.id, 'rule', seed.key, seed.guidance, seed.guidance,
    '2026-11-30 owner rules', owner.user_id
from public.organizations o
join public.branches b on b.organization_id = o.id and b.code = 'MAIN' and b.status = 'active'
cross join lateral (
    select m.user_id from public.organization_memberships m
    where m.organization_id = o.id and m.role = 'owner' and m.status = 'active'
    order by m.user_id
    limit 1
) owner
cross join (values
    ('read-system-first', 'Read from the system first, then report.'),
    ('exhaustive-search', 'Say "not found" only after checking every page of the full list.'),
    ('report-tool-failure', 'State tool failure plainly without excuses.'),
    ('verify-product-and-rate', 'Read the system for product IDs and rates before quoting them.'),
    ('invoice-payment-readback', 'After an invoice or payment, read back the document number and total from the system.'),
    ('preserve-customer-identity', 'Change a customer name or address only when the user instructs you to.'),
    ('clarify-once', 'Ask once if the instruction is unclear instead of guessing.'),
    ('pre-existing-invoice', 'If an invoice number already exists, state that it already existed and never claim it as your own work.')
) seed (key, guidance)
where o.slug = 'm-murad-building-materials-store'
on conflict (organization_id, branch_id, category, key) do nothing;

commit;
