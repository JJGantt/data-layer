-- When each pantry product was last bought, so a row is not read as something he has in the house.
--
-- The pantry says which product he means by a name; nothing marks one used up. A repeat buy of the same
-- product changes no other column, so without this a row bought yesterday and one not bought for months
-- look the same. Null is "no purchase on record".
--
-- Written by recordOrder (src/shopping.ts), from the recorded Walmart cart at the moment the order
-- confirmation empties it, and by set_pantry_item when a product page or Jared gives the date.

alter table pantry_items add column if not exists last_bought date;
