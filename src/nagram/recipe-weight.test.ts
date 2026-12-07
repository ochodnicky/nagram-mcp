/** Weights of recipes and grams ↔ portions: pure, no network. All fixtures are synthetic. */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { emptyNutrients } from './nutrition.js';
import { entryQuantity, gramsToPortions, portionsToGrams, recipeWeight } from './recipe-weight.js';
import type { DiaryEntry, Recipe, RecipeLine, RecipeSummary } from './types.js';

const perPortion = { ...emptyNutrients(), kcal: 400, protein: 20, fat: 12 };

const summary = (over: Partial<RecipeSummary> = {}): RecipeSummary => ({
  recipe_id: 'r', slug: 's', name: 'Pizza', time_minutes: 30, difficulty: 'Easy', meal_types: [], per_portion: perPortion, ideal_portions: 2, grams_per_portion: null, status: 'Approved', ...over,
});
const recipe = (over: Partial<Recipe> = {}): Recipe => ({
  ...summary(), cooking_type: 'Warm', steps: [], diet_types: [],
  ingredients: [
    { food_id: 'a', name: 'Maso', amount: 100, unit: 'g', nutrients: emptyNutrients(), counted: true, category: 'meat' },
    { food_id: 'b', name: 'Voda', amount: 50, unit: 'ml', nutrients: emptyNutrients(), counted: true, category: null },
  ],
  ...over,
});

test('a weight set on the recipe wins, and nutrition per 100 g follows from it', () => {
  const w = recipeWeight(summary({ grams_per_portion: 150 }), null)!;
  assert.equal(w.source, 'recipe');
  assert.equal(w.grams_per_portion, 150);
  assert.equal(w.total_grams, 300);
  assert.equal(w.per_100g.kcal, 266.7);
  assert.equal(w.per_100g.protein, 13.3);
  assert.deepEqual(w.notes, []);
  assert.equal(w.per_100g.fiber, null, 'unknown stays unknown');
});

test('without a set weight it is estimated from the ingredients, with the cooking factor only for "Warm" recipes', () => {
  const warm = recipeWeight(recipe(), { meat: 0.8 })!;
  assert.equal(warm.source, 'estimated');
  assert.equal(warm.grams_per_portion, 130); // 100 × 0.8 + 50
  assert.equal(warm.total_grams, 260);
  assert.ok(warm.notes[0]?.includes('estimated'));
  assert.equal(recipeWeight(recipe({ cooking_type: 'Cold' }), { meat: 0.8 })!.grams_per_portion, 150);
  assert.equal(recipeWeight(recipe(), {})!.grams_per_portion, 150, 'a category the site has no factor for counts as 1');
});

test('pieces and teaspoons count at face value, as on the site, and say so', () => {
  const r = recipe({ ingredients: [{ food_id: 'a', name: 'Vejce', amount: 2, unit: 'piece', nutrients: emptyNutrients(), counted: true, category: null }, { food_id: 'b', name: 'Sůl', amount: 1, unit: 'teaspoon', nutrients: emptyNutrients(), counted: true, category: null }] });
  const w = recipeWeight(r, {})!;
  assert.equal(w.grams_per_portion, 3);
  assert.match(w.notes.join(' '), /piece\/teaspoon|teaspoon\/piece/);
  assert.match(w.notes.join(' '), /finished_weight_g/);
});

test('no weight when nothing says it: no ingredients, a summary without a set weight, or unknown factors', () => {
  assert.equal(recipeWeight(summary(), {}), null);
  assert.equal(recipeWeight(recipe({ ingredients: [] }), {}), null);
  assert.equal(recipeWeight(recipe(), null), null, 'a Warm recipe needs the factors');
  assert.equal(recipeWeight(recipe({ cooking_type: 'Cold' }), null)?.grams_per_portion, 150, 'a Cold one does not');
  assert.equal(recipeWeight(recipe({ ingredients: [{ food_id: 'a', name: 'x', amount: 0, unit: 'g', nutrients: emptyNutrients(), counted: true, category: null }] }), {}), null);
});

test('grams become portions with at most 4 decimals, and nonsense is refused', () => {
  assert.equal(gramsToPortions(220, 150), 1.4667);
  assert.equal(gramsToPortions(75, 150), 0.5);
  assert.equal(gramsToPortions(150, 150), 1);
  assert.throws(() => gramsToPortions(0, 150), /greater than 0/);
  assert.throws(() => gramsToPortions(-5, 150), /greater than 0/);
  assert.throws(() => gramsToPortions(Number.NaN, 150), /greater than 0/);
  assert.throws(() => gramsToPortions(50001, 150), /at most/);
  assert.throws(() => gramsToPortions(0.001, 150), /less than the site can record/);
  assert.equal(portionsToGrams(1.4667, 150), 220);
});

const line = (over: Partial<RecipeLine> = {}, kind: DiaryEntry['kind'] = 'recipe'): DiaryEntry => ({
  entry_id: 'e', kind, item_id: 'r', name: 'Pizza', amount: 1.5, unit: 'portion', nutrients: emptyNutrients(), approximate: false, sub_food_category: null,
  recipe: { portions: 1.5, cooked_grams: null, grams_per_portion: null, is_modification: false, slug: 's', ...over },
});

test('a diary line is read in both units, whichever it was written in', () => {
  assert.deepEqual(entryQuantity(line({ cooked_grams: 225, grams_per_portion: 150 })), { portions: 1.5, grams: 225, logged_in: 'grams', grams_per_portion: 150 });
  assert.deepEqual(entryQuantity(line({ grams_per_portion: 150 })), { portions: 1.5, grams: 225, logged_in: 'portions', grams_per_portion: 150 });
  // a line written in grams for a recipe with no set weight still shows the weight of a portion
  assert.deepEqual(entryQuantity(line({ cooked_grams: 180 })), { portions: 1.5, grams: 180, logged_in: 'grams', grams_per_portion: 120 });
  // portions of a recipe whose weight is not known: no grams
  assert.deepEqual(entryQuantity(line()), { portions: 1.5, grams: null, logged_in: 'portions', grams_per_portion: null });
  const food: DiaryEntry = { ...line(), kind: 'food' };
  assert.equal(entryQuantity(food), null);
  delete (food as { recipe?: unknown }).recipe;
  assert.equal(entryQuantity(line({}, 'food')), null);
});
