-- What a Walmart order actually delivered, read off its order page by the Pi's signed-in browser when the
-- "Delivered" mail arrives (src/walmartOrder.ts). The mail itself names one item.
create table if not exists walmart_order_items (
  order_number text not null references walmart_orders(order_number) on delete cascade,
  item_id      text not null,
  name         text not null,
  quantity     numeric not null,
  bought       date not null,            -- the order's date, kept here so "what was bought lately" is one read
  primary key (order_number, item_id)
);
create index if not exists walmart_order_items_bought_idx on walmart_order_items (bought desc);

alter table walmart_orders
  add column if not exists delivered_at   timestamptz,                     -- a "Delivered" mail came
  add column if not exists delivery_mails text[] not null default '{}',    -- their Gmail ids; an order can come in parts
  add column if not exists page_read_at   timestamptz;                     -- the page was read after the latest of them

-- Orders from before this existed are not owed a read.
update walmart_orders set page_read_at = now() where page_read_at is null;
