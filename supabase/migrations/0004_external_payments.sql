-- Payments recorded by hand in the accounting system (checks, cash, ...) mirrored onto the Pay Center invoice,
-- so the customer's payment link shows the real balance.

alter table merchants add column if not exists external_payments boolean not null default false;

create table if not exists external_payments (
  merchant_id      uuid not null references merchants(id) on delete cascade,
  acct_payment_id  text not null,
  acct_invoice_id  text not null,
  pc_invoice_id    text not null,
  external_id      text not null,
  cents            bigint not null,
  paid_on          text not null,
  display_name     text not null default '',
  state            text not null check (state in ('pushing', 'pushed', 'removed', 'review', 'uncertain', 'resolved')),
  reason           text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  primary key (merchant_id, acct_payment_id)
);
create index if not exists external_payments_invoice on external_payments (merchant_id, pc_invoice_id);

alter table external_payments enable row level security;
