import { test } from 'node:test';
import assert from 'node:assert/strict';
import { servingsFor, labelIngredient, acceptedUnits, itemLine, datesText, classify, pantryPatch, HOME_RADIUS_M } from '../dist/pantry.js';
import { pickFixAt } from '../dist/location.js';

const yumYum = { id: 1, product: "Terry Ho's Reduced Calorie Yum Yum Sauce", serving_amount: 2, serving_unit: 'tbsp', serving_g: 30,
  calories: 90, protein_g: 0, carbs_g: 2, fat_g: 7, produce_type: null };
const bagel = { id: 2, product: "Dave's Killer Bread Epic Everything Bagel", serving_amount: 1, serving_unit: 'bagel', serving_g: 99,
  calories: 260, protein_g: 13, carbs_g: 45, fat_g: 4.5, produce_type: null };
const edamame = { id: 3, product: 'Great Value Edamame in Pods', serving_amount: 1, serving_unit: 'cup', serving_g: 85,
  calories: 100, protein_g: 9, carbs_g: 8, fat_g: 4, produce_type: 'other_vegetable' };

test('a portion converts to label servings by unit kind', () => {
  assert.equal(servingsFor(yumYum, 2, 'tbsp'), 1, 'the label unit');
  assert.equal(servingsFor(yumYum, 4, 'Tablespoons'), 2, 'aliases and plurals');
  assert.equal(servingsFor(yumYum, 3, 'tsp'), 0.5, 'another volume');
  assert.equal(servingsFor(yumYum, 60, 'g'), 2, 'grams through the printed weight');
  assert.equal(servingsFor(yumYum, 1.5, 'serving'), 1.5);
  assert.equal(servingsFor(bagel, 2, ''), 2, 'a bare count against a counted serving');
  assert.equal(servingsFor(bagel, 1, 'cup'), null, 'volume against a count cannot be related');
  assert.equal(servingsFor({ ...yumYum, serving_g: null }, 30, 'g'), null, 'no weight printed: grams cannot be related');
});

test('each item states the units it accepts, and those are exactly the ones that convert', () => {
  const milk = { id: 21, names: ['milk'], product: 'Great Value Fat-Free Milk', serving_amount: 1, serving_unit: 'cup', serving_g: null,
    calories: 90, protein_g: 8, carbs_g: 13, fat_g: 0, produce_type: null };
  const oats = { ...yumYum, serving_amount: 40, serving_unit: 'g', serving_g: 40 };
  for (const [item, ok, bad] of [[milk, ['ml', 'cup', 'serving'], ['g']], [yumYum, ['tsp', 'g', 'serving'], ['']], [bagel, ['bagel', 'g', 'serving'], ['cup']], [oats, ['g', 'oz', 'serving'], ['cup']]]) {
    const text = acceptedUnits(item);
    for (const u of ok) assert.notEqual(servingsFor(item, 1, u), null, `${item.product}: ${u} converts`);
    for (const u of bad) assert.equal(servingsFor(item, 1, u), null, `${item.product}: ${u} does not`);
    const claimsGrams = !/NOT grams/.test(text) && /grams|a weight/.test(text);
    assert.equal(claimsGrams, servingsFor(item, 1, 'g') != null, `${item.product}: '${text}' offers grams only when grams convert`);
  }
  assert.match(acceptedUnits(milk), /NOT grams/);
  assert.match(itemLine({ ...milk, retailer: null, notes: null, retired_at: null, last_bought: null, added_at: '2026-11-26T00:57:45Z', updated_at: '2026-11-26T00:57:45Z' }), /amounts in: .*NOT grams/);
  assert.throws(() => labelIngredient(milk, 321, 'g'), /accepts a volume .*NOT grams/);
});

test('the logged ingredient carries label macros scaled to the portion', () => {
  const ing = labelIngredient(yumYum, 1, 'tbsp');
  assert.deepEqual(ing, { food: yumYum.product, amount: 1, unit: 'tbsp', calories: 45, protein_g: 0, carbs_g: 1, fat_g: 3.5 });
  assert.throws(() => labelIngredient(bagel, 1, 'cup'), /can't convert/);
  assert.throws(() => labelIngredient(yumYum, 0, 'tbsp'), /positive/);
});

test('packaged produce gets its gram weight for the produce goals', () => {
  const ing = labelIngredient(edamame, 0.5, 'cup');
  assert.equal(ing.produce_type, 'other_vegetable');
  assert.equal(ing.produce_g, 42.5);
});

test('away only when the whole fix is outside the home radius', () => {
  const home = { lat: 40, lon: -75 };
  assert.equal(classify(home, { ...home, acc: 10 }).state, 'home');
  // ~1.1 km north
  const far = { lat: 40.01, lon: -75 };
  assert.equal(classify(home, { ...far, acc: 20 }).state, 'away');
  assert.equal(classify(home, { ...far, acc: 2000 }).state, 'home', 'a fix too coarse to place him elsewhere is not away');
  // just past the radius with a tight fix
  const edge = { lat: home.lat + (HOME_RADIUS_M + 60) / 111_000, lon: home.lon };
  assert.equal(classify(home, { ...edge, acc: 10 }).state, 'away');
});

test('the fix for a past moment is the last one before it, preferring a nearby GPS-grade fix', () => {
  const t = (hm) => `2026-11-25T${hm}:00Z`;
  const at = Date.parse(t('18:00'));
  const gps = { device: 'phone', lat: 1, lon: 1, acc: 10, at: t('17:50') };
  const coarse = { device: 'watch', lat: 2, lon: 2, acc: 900, at: t('17:55') };
  const after = { device: 'phone', lat: 3, lon: 3, acc: 10, at: t('18:20') };
  assert.equal(pickFixAt([gps, coarse, after], at), gps);
  assert.equal(pickFixAt([coarse, after], at), coarse, 'coarse is still better than nothing before');
  assert.equal(pickFixAt([after], at), after, 'nothing before: the first after');
  assert.equal(pickFixAt([], at), null);
});

test('a row says when it was last bought and listed, in his days, and says so when no purchase is known', () => {
  const row = { last_bought: null, added_at: '2026-11-26T00:57:45Z', updated_at: '2026-11-26T02:54:00Z' };
  assert.equal(datesText(row, '2027-01-01'), 'no purchase on record, listed 2026-11-25');
  assert.equal(datesText({ ...row, last_bought: '2026-12-17', updated_at: '2026-12-20T15:00:00Z' }, '2027-01-01'),
    'last bought 2026-12-17 (15 days ago), listed 2026-11-25, edited 2026-12-20');
  assert.match(datesText({ ...row, last_bought: '2027-01-01' }, '2027-01-01'), /\(today\)/);
});

test('a last-bought date is a real day that has happened', () => {
  assert.deepEqual(pantryPatch({ last_bought: '2026-12-17' }, false), { last_bought: '2026-12-17' });
  assert.deepEqual(pantryPatch({ last_bought: '' }, false), { last_bought: null });
  for (const bad of ['2026-02-30', 'Dec 17', '2999-01-01']) assert.throws(() => pantryPatch({ last_bought: bad }, false), /last_bought/, bad);
});

test('a new pantry row needs its whole label; an edit only what it changes', () => {
  assert.throws(() => pantryPatch({ names: ['teriyaki'], product: 'G Hughes Sugar Free Teriyaki' }, true), /needs serving_amount/);
  assert.deepEqual(pantryPatch({ names: [' Teriyaki ', 'teriyaki'] }, false), { names: ['teriyaki'] });
  assert.throws(() => pantryPatch({ calories: -1 }, false), /non-negative/);
  assert.throws(() => pantryPatch({ produce_type: 'grain' }, false), /produce_type/);
});
