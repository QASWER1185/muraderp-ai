begin;

alter table public.customer_payment_allocations add column advance_applied_at timestamptz;
alter table public.customer_payment_allocations drop constraint customer_payment_invoice_unique;
create unique index customer_payment_initial_invoice_idx
  on public.customer_payment_allocations(payment_id, invoice_id) where advance_applied_at is null;

-- Keep the existing authoritative receipt, ledger, and journal posting path.
do $migration$
declare
  definition text := pg_get_functiondef(
    'public.record_customer_payment(uuid,uuid,uuid,text,text,bigint,date,numeric,text,text,text,text,jsonb,text,text)'::regprocedure
  );
begin
  if strpos(definition, ' or jsonb_array_length(p_allocations)=0') = 0
     or strpos(definition, 'v_total_allocated <> p_amount') = 0 then
    raise exception 'The authoritative customer payment function differs from the expected version';
  end if;
  definition := replace(definition, ' or jsonb_array_length(p_allocations)=0', '');
  definition := replace(definition, 'A customer payment must contain at least one allocation', 'Payment allocations must be an array');
  definition := replace(definition,
    'if v_total_allocated <> p_amount then',
    $rule$if v_total_allocated > p_amount or (v_total_allocated < p_amount and
    (upper(btrim(p_currency_code)) <> 'PKR' or p_amount <> round(p_amount,2) or exists (
      select 1 from jsonb_to_recordset(p_allocations) as item(amount numeric)
      where amount <> round(amount,2)
    ))) then$rule$);
  definition := replace(definition, 'Payment amount must equal the total invoice allocations',
    'Allocations cannot exceed the payment amount. Advance receipts must be in PKR with at most two decimal places.');
  execute definition;
end;
$migration$;

create table private.customer_advance_requests (
  organization_id uuid not null,
  branch_id uuid not null,
  actor_user_id uuid not null,
  request_key text not null,
  invoice_id bigint not null,
  amount numeric not null,
  result jsonb,
  primary key (organization_id, branch_id, actor_user_id, request_key)
);

create function public.customer_advance_summary(p_organization_id uuid, p_branch_id uuid, p_customer_id bigint default null)
returns jsonb language sql stable security definer set search_path = '' as $$
  with receipts as (
    select p.id, p.customer_id, p.payment_date,
      p.amount - coalesce(sum(a.amount) filter (where a.advance_applied_at is null),0) as advance
    from public.customer_payments p
    left join public.customer_payment_allocations a on a.payment_id=p.id
    where p.organization_id=p_organization_id and p.branch_id=p_branch_id
      and p.currency_code='PKR' and (p_customer_id is null or p.customer_id=p_customer_id)
    group by p.id
  ), events as (
    select r.customer_id, r.payment_date as event_date, r.id as payment_id,
      null::bigint as allocation_id, null::bigint as invoice_id, r.advance as amount
    from receipts r where r.advance > 0
    union all
    select r.customer_id, (a.advance_applied_at at time zone 'Asia/Karachi')::date,
      r.id, a.id, a.invoice_id, -a.amount
    from receipts r join public.customer_payment_allocations a on a.payment_id=r.id
    where a.advance_applied_at is not null and r.advance > 0
  ), balances as (
    select e.customer_id, c.name as customer_name, round(sum(e.amount),2) as advance_balance
    from events e join public.customers c on c.id=e.customer_id and c.organization_id=p_organization_id
    group by e.customer_id,c.name having round(sum(e.amount),2)>0
  ), history as (
    select event_date, payment_id, allocation_id, invoice_id, amount,
      round(sum(amount) over (order by event_date, allocation_id nulls first, payment_id),2) as advance_balance
    from events where p_customer_id is not null
  )
  select jsonb_build_object(
    'balances', coalesce((select jsonb_agg(to_jsonb(b) order by b.customer_id) from balances b),'[]'::jsonb),
    'history', coalesce((select jsonb_agg(to_jsonb(h) order by h.event_date, h.allocation_id nulls first, h.payment_id) from history h),'[]'::jsonb)
  );
$$;

create function public.apply_customer_advance(
  p_organization_id uuid, p_branch_id uuid, p_actor_user_id uuid,
  p_service_principal text, p_invoice_id bigint, p_amount numeric, p_request_key text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  target public.invoices%rowtype;
  prior private.customer_advance_requests%rowtype;
  receipt record;
  receipt_ids bigint[];
  remaining numeric := p_amount;
  applied numeric;
  paid numeric;
  credited numeric;
  payable numeric;
  v_result jsonb;
begin
  perform private.assert_authoritative_non_sales_context(
    p_organization_id, p_branch_id, p_actor_user_id, p_service_principal,
    'customer-payment.create', 'customer-payment.create', 'payments.create'
  );
  if p_amount is null or p_amount <= 0 or p_amount <> round(p_amount,2)
     or nullif(btrim(p_request_key),'') is null or length(p_request_key)>255 then
    raise exception using errcode='22023', message='A positive PKR amount and a valid Idempotency-Key are required';
  end if;

  insert into private.customer_advance_requests(organization_id,branch_id,actor_user_id,request_key,invoice_id,amount)
  values(p_organization_id,p_branch_id,p_actor_user_id,p_request_key,p_invoice_id,p_amount)
  on conflict do nothing;
  if not found then
    select * into strict prior from private.customer_advance_requests
    where organization_id=p_organization_id and branch_id=p_branch_id and actor_user_id=p_actor_user_id
      and request_key=p_request_key;
    if prior.invoice_id <> p_invoice_id or prior.amount <> p_amount then
      raise exception using errcode='P0001', message='The Idempotency-Key was already used for another advance application';
    end if;
    return prior.result;
  end if;

  select * into target from public.invoices
  where id=p_invoice_id and organization_id=p_organization_id and branch_id=p_branch_id;
  if not found then
    raise exception using errcode='42501', message='Invoice is outside the authorized workspace';
  end if;

  -- Lock receipts by ID before the invoice, matching payment reversal's lock order.
  select array_agg(locked.id) into receipt_ids from (
    select p.id from public.customer_payments p
    where p.organization_id=p_organization_id and p.branch_id=p_branch_id
      and p.customer_id=target.customer_id and p.currency_code='PKR'
    order by p.id for update
  ) locked;
  select * into target from public.invoices
  where id=p_invoice_id and organization_id=p_organization_id and branch_id=p_branch_id
  for update;
  if not found or target.status not in ('POSTED','PARTIALLY_PAID','PAID') or target.currency_code <> 'PKR' then
    raise exception using errcode='22023', message='Advance can only be applied to a posted PKR invoice';
  end if;

  select coalesce(sum(amount),0) into paid from public.customer_payment_allocations where invoice_id=target.id;
  select coalesce(sum(grand_total),0) into credited from public.credit_notes where invoice_id=target.id and status='POSTED';
  payable := target.grand_total + coalesce(target.pass_through_rent,0);
  if p_amount > payable - paid - credited then
    raise exception using errcode='P0002', message='Advance amount exceeds invoice outstanding balance';
  end if;

  for receipt in
    select p.id, trunc(p.amount - coalesce(sum(a.amount),0),2) as available
    from public.customer_payments p left join public.customer_payment_allocations a on a.payment_id=p.id
    where p.organization_id=p_organization_id and p.branch_id=p_branch_id
      and p.customer_id=target.customer_id and p.currency_code='PKR' and p.id=any(receipt_ids)
    group by p.id having trunc(p.amount - coalesce(sum(a.amount),0),2)>0
    order by p.payment_date,p.id
  loop
    applied := least(remaining,receipt.available);
    insert into public.customer_payment_allocations(organization_id,branch_id,payment_id,invoice_id,amount,advance_applied_at)
    values(p_organization_id,p_branch_id,receipt.id,target.id,applied,statement_timestamp());
    remaining := remaining - applied;
    exit when remaining=0;
  end loop;
  if remaining > 0 then
    raise exception using errcode='P0002', message='Advance amount exceeds available customer advance';
  end if;

  update public.invoices set status=case when paid+credited+p_amount>=payable then 'PAID' else 'PARTIALLY_PAID' end,
    updated_at=now() where id=target.id
    returning jsonb_build_object('invoice_id',id,'status',status,'paid',paid+p_amount,
      'outstanding',payable-paid-credited-p_amount,'amount_applied',p_amount) into v_result;
  update private.customer_advance_requests set result=v_result
    where organization_id=p_organization_id and branch_id=p_branch_id and actor_user_id=p_actor_user_id
      and request_key=p_request_key;
  return v_result;
end;
$$;

revoke all on function public.customer_advance_summary(uuid,uuid,bigint),
  public.apply_customer_advance(uuid,uuid,uuid,text,bigint,numeric,text) from public,anon,authenticated;
grant execute on function public.customer_advance_summary(uuid,uuid,bigint),
  public.apply_customer_advance(uuid,uuid,uuid,text,bigint,numeric,text) to service_role;

commit;
