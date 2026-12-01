begin;

-- Source: the five MUSE workflow steps in Git commit 86d4fa3.
insert into public.copilot_memories
    (organization_id, branch_id, category, key, value, evidence, source, verified_by)
select o.id, b.id, 'lesson', seed.key, seed.guidance, seed.guidance,
    'repository MUSE workflow (86d4fa3)', owner.user_id
from public.organizations o
join public.branches b on b.organization_id = o.id and b.code = 'MAIN' and b.status = 'active'
cross join lateral (
    select m.user_id from public.organization_memberships m
    where m.organization_id = o.id and m.role = 'owner' and m.status = 'active'
    order by m.user_id
    limit 1
) owner
cross join (values
    ('inspect-and-clarify', 'Step 1 [Inspect & Clarify]:
- Scan the parchi image thoroughly.
- If any line is illegible or ambiguous, compile ALL questions into a SINGLE message specifying Line Numbers. Never play guessing games or ask piecemeal questions.'),
    ('resolve-and-match', 'Step 2 [Resolve & Match]:
- Match items against active catalog using standard sizes and aliases.
- Calculate: Full List Price -> Discount % -> Net Amount.
- Keep Misc/Hardware items strictly at Flat 0% discount.'),
    ('sequential-preservation', 'Step 3 [Sequential Preservation]:
- Maintain the EXACT chronological sequence (Lines 1 to N) of the handwritten slip.
- NEVER group or re-sort lines by category, size, or material in preview, print, or database records.'),
    ('commit-and-live-readback', 'Step 4 [Commit & Live Readback]:
- Execute write tool call.
- Immediately trigger GET /estimates/:id to fetch verified database state.'),
    ('honest-presentation', 'Step 5 [Honest Presentation]:
- Display full preview: SR | Description | Qty | List Rate | Disc% | Net | Amount.
- Verify against baseline totals: Subtotal - Total Discount + Carriage = Grand Total.')
) seed (key, guidance)
where o.slug = 'm-murad-building-materials-store'
on conflict (organization_id, branch_id, category, key) do nothing;

commit;
