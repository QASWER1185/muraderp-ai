begin;
do $$
declare
  org uuid := gen_random_uuid();
  branch uuid := gen_random_uuid();
  actor uuid := gen_random_uuid();
  customer bigint;
  invoice bigint;
  next_invoice bigint;
  response jsonb;
  snapshot jsonb;
begin
  insert into auth.users(id) values(actor);
  insert into public.organizations(id,name,slug) values(org,'Advance test',org::text);
  insert into public.organization_memberships(organization_id,user_id,role,status) values(org,actor,'owner','active');
  insert into public.branches(id,organization_id,code,name,status) values(branch,org,'TEST','Test branch','active');
  insert into public.branch_access_grants(organization_id,branch_id,user_id,status) values(org,branch,actor,'active');
  insert into public.customers(organization_id,name,phone,city) values(org,'Test customer','0','Test') returning id into customer;
  insert into public.invoices(organization_id,branch_id,invoice_number,customer_id,source_type,issue_date,currency_code,status,subtotal,grand_total)
  values(org,branch,'TEST-ADVANCE-FULL',customer,'DIRECT','2026-11-29','PKR','POSTED',1066719.80,1066719.80) returning id into invoice;
  insert into public.invoices(organization_id,branch_id,invoice_number,customer_id,source_type,issue_date,currency_code,status,subtotal,grand_total)
  values(org,branch,'TEST-ADVANCE-NEW',customer,'DIRECT','2026-11-29','PKR','POSTED',1100,1100) returning id into next_invoice;
  perform public.record_customer_payment(org,branch,actor,'advance-regression','customer-payment.create',
    customer,'2026-11-29',1066719.80,'PKR','CASH',null,null,
    jsonb_build_array(jsonb_build_object('invoice_id',invoice,'amount',1066719.80)),'full',repeat('1',64));
  perform public.record_customer_payment(org,branch,actor,'advance-regression','customer-payment.create',
    customer,'2026-11-21',133280.20,'PKR','CASH',null,null,'[]','advance',repeat('2',64));
  perform public.record_customer_payment(org,branch,actor,'advance-regression','customer-payment.create',
    customer,'2026-11-21',133280.20,'PKR','CASH',null,null,'[]','advance',repeat('2',64));
  if (select sum(amount) from public.customer_payments where customer_id=customer) <> 1200000.00
    or (select status from public.invoices where id=invoice) <> 'PAID'
    or (public.customer_advance_summary(org,branch,customer)#>>'{balances,0,advance_balance}')::numeric is distinct from 133280.20 then
    raise exception 'Full payment or pure advance totals were incorrect';
  end if;
  if public.customer_advance_summary(org,gen_random_uuid(),customer)->'balances' <> '[]'::jsonb then
    raise exception 'Advance escaped the branch boundary';
  end if;

  perform public.record_customer_payment(org,branch,actor,'advance-regression','customer-payment.create',
    customer,'2026-11-29',150,'PKR','CASH',null,null,
    jsonb_build_array(jsonb_build_object('invoice_id',next_invoice,'amount',100)),'partial',repeat('3',64));
  if (public.customer_advance_summary(org,branch,customer)#>>'{balances,0,advance_balance}')::numeric is distinct from 133330.20 then
    raise exception 'Partial receipt remainder was incorrect';
  end if;

  select jsonb_agg(to_jsonb(g) order by g.journal_entry_id,g.code) into snapshot
    from public.general_ledger g where g.organization_id=org;
  response := public.apply_customer_advance(org,branch,actor,'advance-regression',next_invoice,1000,'apply');
  if response->>'status' <> 'PAID' or (response->>'outstanding')::numeric <> 0
    or (response->>'paid')::numeric <> 1100 or
    response <> public.apply_customer_advance(org,branch,actor,'advance-regression',next_invoice,1000,'apply') then
    raise exception 'Advance application or retry did not settle the invoice';
  end if;
  if (public.customer_advance_summary(org,branch,customer)#>>'{balances,0,advance_balance}')::numeric is distinct from 132330.20
    or snapshot is distinct from (select jsonb_agg(to_jsonb(g) order by g.journal_entry_id,g.code) from public.general_ledger g where g.organization_id=org)
    or (select count(*) from public.customer_payments where customer_id=customer) <> 3 then
    raise exception 'Advance application changed the financial ledger or reported the wrong balance';
  end if;
  begin
    perform public.apply_customer_advance(org,branch,actor,'advance-regression',next_invoice,1,'too-much');
    raise exception 'Advance application accepted an amount beyond outstanding';
  exception when sqlstate 'P0002' then null;
  end;
end;
$$;
rollback;
