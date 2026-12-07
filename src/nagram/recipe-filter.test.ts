/** The recipe filter: query string, the site's stored form, and back. No network. */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { checkFilter, filterToQuery, filterToStored, isEmptyFilter, mergeFilters, parseSavedFilter, type RecipeFilter } from './recipe-filter.js';

const EGG = 'e3664726-0a08-417f-975a-ccfb8fe7b505';
const q = (f: RecipeFilter) => {
  const { diet_types, ...rest } = Object.fromEntries(filterToQuery(f));
  assert.ok(diet_types, 'a diet is always sent');
  return rest;
};

test('the query carries only what narrows the search, the way the site\'s own page builds it', () => {
  assert.deepEqual(q({}), {});
  assert.equal(filterToQuery({}).get('diet_types'), 'Without restrictions', 'else every recipe is listed twice: once more as the variant for another diet');
  assert.equal(filterToQuery({ diet: 'Diabetic' }).get('diet_types'), 'Diabetic');
  assert.deepEqual(q({ diet: 'Without restrictions', dietary_preference: 'All', dietary_goal: 'Weight maintain', cooking_type: ['Warm', 'Cold'], difficulty: ['Easy', 'Medium', 'Difficult'] }), {}, 'defaults and "everything" send nothing');
  assert.deepEqual(q({ dietary_goal: 'Eat healthy' }), { dietary_goal: 'Weight loss' });
  assert.deepEqual(q({ cooking_type: ['Cold'], difficulty: ['Easy', 'Medium'], meal_types: ['Lunch', 'Dinner', 'Lunch'] }), { cooking_type: 'Cold', difficulty: 'Easy,Medium', meal_types: 'Lunch,Dinner' });
  assert.deepEqual(q({ time_min: 5, time_max: 30, kcal_min: 100, kcal_max: 500 }), { time_minutes__gte: '5', time_minutes__lte: '30', calories__gte: '100', calories__lte: '500' });
  assert.deepEqual(q({ must_ingredients: [EGG], pantry_ingredients: [EGG], exclude_ingredients: [EGG] }), { must_ingredients: EGG, pantry_ingredients: EGG, exclude_ingredients: EGG });
});

test('ordering: lowest first by default, highest first on request, newest first by default', () => {
  assert.equal(q({ order_by: 'time' })['order'], 'time_minutes');
  assert.equal(q({ order_by: 'protein', order_direction: 'desc' })['order'], '-protein_in_total');
  assert.equal(q({ order_by: 'newest' })['order'], '-created_at');
  assert.equal(q({ order_by: 'newest', order_direction: 'asc' })['order'], 'created_at');
  assert.equal(q({ order_direction: 'desc' })['order'], undefined, 'a direction alone orders nothing');
});

test('a filter is checked before it is sent', () => {
  assert.throws(() => checkFilter({ time_min: 40, time_max: 30 }), /time_min/);
  assert.throws(() => checkFilter({ kcal_min: 600, kcal_max: 500 }), /kcal_min/);
  assert.throws(() => checkFilter({ exclude_ingredients: ['egg'] }), /food_id/);
  assert.equal(isEmptyFilter({}), true);
  assert.equal(isEmptyFilter({ meal_types: [] }), true);
  assert.equal(isEmptyFilter({ kcal_max: 0 }), false);
  assert.deepEqual(mergeFilters({ kcal_max: 500, diet: 'Diabetic' }, { kcal_max: 400, diet: undefined }), { kcal_max: 400, diet: 'Diabetic' });
  assert.deepEqual(mergeFilters({ order_by: 'protein', order_direction: 'desc' }, { order_by: 'time' }), { order_by: 'time' }, 'a new order field brings no old direction');
  assert.deepEqual(mergeFilters({ order_by: 'protein', order_direction: 'desc' }, { order_direction: 'asc' }), { order_by: 'protein', order_direction: 'asc' });
  assert.equal(isEmptyFilter({ order_direction: 'desc' }), true, 'a direction alone orders nothing');
  assert.equal(isEmptyFilter({ diet: 'Without restrictions', dietary_preference: 'All', dietary_goal: 'Weight maintain', cooking_type: ['Warm', 'Cold'], difficulty: ['Easy', 'Medium', 'Difficult'] }), true, 'the site\'s defaults narrow nothing');
  assert.equal(isEmptyFilter({ cooking_type: ['Warm'] }), false);
  assert.equal(filterToQuery({ must_ingredients: [EGG, EGG] }).get('must_ingredients'), EGG);
});

test('the stored form is the form state, and reads back to the same criteria', () => {
  const f: RecipeFilter = { meal_types: ['Dinner'], cooking_type: ['Warm'], difficulty: ['Easy'], time_max: 40, kcal_min: 200, kcal_max: 600, order_by: 'protein', order_direction: 'desc', dietary_preference: 'Vegan' };
  const stored = filterToStored('Večeře', f, 'user');
  assert.deepEqual(stored['time_minutes'], [10, 40]);
  assert.deepEqual(stored['calorie_span'], [200, 600]);
  assert.equal(stored['orderingDirection'], '-');
  const back = parseSavedFilter({ guid: 'g', ...stored });
  assert.deepEqual(back?.criteria, { ...f, diet: 'Without restrictions', dietary_goal: 'Weight maintain' });
  assert.equal(parseSavedFilter({ ...stored }), null, 'no id, no filter');
});

test('"newest" is stored the other way round, as the site does, and ingredients may be records or ids', () => {
  assert.equal(filterToStored('n', { order_by: 'newest' }, 'u')['orderingDirection'], '+');
  assert.equal(filterToStored('n', { order_by: 'newest', order_direction: 'asc' }, 'u')['orderingDirection'], '-');
  for (const dir of ['asc', 'desc'] as const) assert.equal(parseSavedFilter({ guid: 'g', ...filterToStored('n', { order_by: 'newest', order_direction: dir }, 'u') })?.criteria.order_direction, dir);
  const parsed = parseSavedFilter({ guid: 'g', name: 'n', must_ingredients: [{ guid: EGG, name: 'Vejce' }, EGG, { name: 'broken' }], time_minutes: [], calorie_span: [], orderingVar: null, orderingDirection: null });
  assert.deepEqual(parsed?.criteria, { must_ingredients: [EGG, EGG] });
});

test('a stored filter cannot hold foods or leave the sliders', () => {
  assert.throws(() => filterToStored('n', { must_ingredients: [EGG] }, 'u'), /cannot hold foods/);
  assert.throws(() => filterToStored('n', { time_max: 200 }, 'u'), /between 10 and 120/);
  assert.throws(() => filterToStored('n', { kcal_max: 900 }, 'u'), /between 50 and 850/);
  assert.throws(() => filterToStored('n', { kcal_min: 20 }, 'u'), /between 50 and 850/);
  for (const f of [{ time_max: 5 }, { time_min: 200 }, { time_min: 5 }, { kcal_max: 20 }, { kcal_min: 900 }, { kcal_max: 10 }] as RecipeFilter[]) assert.throws(() => filterToStored('n', f, 'u'), /between/, JSON.stringify(f));
  assert.deepEqual(filterToStored('n', { time_min: 10, time_max: 120, kcal_min: 50, kcal_max: 850 }, 'u')['time_minutes'], [10, 120], 'the slider ends themselves are fine');
});
