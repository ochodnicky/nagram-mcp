#!/usr/bin/env node
/**
 * Live smoke test: runs the compiled client against the real nagram.cz with
 * YOUR account, to catch the site changing under us.
 *
 *   npm run build && NAGRAM_EMAIL=... NAGRAM_PASSWORD=... node scripts/smoke.mjs
 *   ... node scripts/smoke.mjs --write      # also exercises the write paths
 *
 * Default mode only reads. With --write, every write happens on a test day that
 * is completely empty: the first empty day at least 30 days ahead, together with
 * the day after it (the run aborts if either has entries). Everything created
 * there is deleted again (the days are removed, an own food is created and
 * removed, a water log is added and removed), and the run ends by checking that
 * both days are empty again. Nothing on today or earlier days is ever modified:
 * the body-measurement write is not exercised here (a record cannot be deleted
 * again), it is covered by the unit tests. Press Ctrl-C and the clean-up still
 * runs. Exit code 1 if any check fails.
 */

const dist = p => new URL(`../dist/${p}`, import.meta.url).href;
const { NagramClient, todayPrague, shiftDate, DRINK_CATEGORIES } = await import(dist('nagram/client.js'));
const { rankNutrient } = await import(dist('nagram/ranking.js'));
const { entriesToCsv } = await import(dist('nagram/export.js'));
const { summarizeStats } = await import(dist('nagram/stats.js'));

if (!process.env.NAGRAM_EMAIL || !process.env.NAGRAM_PASSWORD) {
  console.error('Set NAGRAM_EMAIL and NAGRAM_PASSWORD in the environment first.');
  process.exit(2);
}
const WRITE = process.argv.includes('--write');
const client = new NagramClient({ email: process.env.NAGRAM_EMAIL, password: process.env.NAGRAM_PASSWORD });

let failures = 0;
let interrupted = false;
const ok = (name, cond, extra = '') => {
  if (interrupted) throw new Error('interrupted by Ctrl-C');
  if (!cond) failures += 1;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? `  — ${extra}` : ''}`);
};
const section = t => console.log(`\n=== ${t} ===`);
const sum = day => day.meals.reduce((n, m) => n + m.entries.length, 0);

const today = todayPrague();
console.log(`today ${today}, mode: ${WRITE ? 'READ + WRITE (empty test days only)' : 'read-only'}`);

// ------------------------------------------------------------------ reads
section('Food search');
const eggs = await client.searchFoods('vejce', 5);
ok('search finds eggs', eggs.items.length > 0, eggs.items.map(f => `${f.name} [${f.unit}]`).join(' | '));
const boiled = eggs.items.find(f => f.unit === 'piece') ?? eggs.items[0];
const one = await client.getFood(boiled.food_id);
const sliced = (await client.searchFoods('eidam', 30)).items.find(f => f.unit === 'g' && f.servings.some(s => s.serving === 'slice'));
ok('foods carry named servings', Boolean(sliced), sliced ? `${sliced.name}: ${sliced.servings.map(s => `${s.serving} ${s.amount} g`).join(', ')}` : 'no sliced cheese found');
ok('get_food by id', one.food_id === boiled.food_id && one.nutrients.kcal !== null, `${one.name}: ${one.nutrients.kcal} kcal per ${one.per_amount} ${one.unit}`);
ok('accent-free search matches accented names', (await client.searchFoods('Rajče', 3)).items.some(f => /raj/i.test(f.name)));
const fav = await client.listFavoriteFoods(undefined, 5, 0);
ok('favourites', fav.items.length > 0 || fav.total === 0, `${fav.total} favourites`);
const recent = await client.listRecentFoods(5, 0);
ok('recent foods', recent.items.length > 0 || recent.total === 0, `${recent.total} recent`);
const own = await client.listOwnFoods(undefined, 5, 0);
ok('own foods', own.items.every(f => f.is_own), `${own.total} own`);

section('Recipes');
const rs = await client.searchRecipes('kure', 3);
ok('recipe search', rs.items.length > 0, rs.items.map(r => `${r.name} ${r.per_portion.kcal} kcal/portion`).join(' | '));
const recipe = await client.getRecipe(rs.items[0].slug);
ok('recipe detail has ingredients and steps', recipe.ingredients.length > 0 && recipe.steps.length > 0, `${recipe.ingredients.length} ingredients, ${recipe.steps.length} steps`);
ok('recipe by id', (await client.getRecipe(recipe.recipe_id)).slug === recipe.slug);
ok('favourite recipes', (await client.listFavoriteRecipes(5, 0)).total >= 0);
const filtered = await client.searchRecipes(undefined, 8, { filter: { meal_types: ['Dinner'], kcal_max: 400, time_max: 30, order_by: 'protein', order_direction: 'desc' } });
ok('filter-only search: nothing above 400 kcal / 30 min, richest in protein first', filtered.items.length > 1 && filtered.items.every(r => r.per_portion.kcal <= 400 && (r.time_minutes ?? 0) <= 30 && r.meal_types.includes('Dinner')) && filtered.items.every((r, i, a) => i === 0 || r.per_portion.protein <= a[i - 1].per_portion.protein), `${filtered.total} match, top ${filtered.items[0]?.name} ${filtered.items[0]?.per_portion.protein} g`);
const veg = await client.searchRecipes(undefined, 5, { filter: { dietary_preference: 'Vegan', difficulty: ['Easy'] } });
ok('vegan, easy', veg.items.length > 0 && veg.items.every(r => r.difficulty === 'Easy'), `${veg.total} match`);
const newest = await client.searchRecipes(undefined, 5, { filter: { order_by: 'newest' } });
const oldest = await client.searchRecipes(undefined, 5, { filter: { order_by: 'newest', order_direction: 'asc' } });
ok('newest and oldest differ', newest.items[0]?.recipe_id !== oldest.items[0]?.recipe_id);
const withEgg = await client.searchRecipes(undefined, 3, { filter: { must_ingredients: ['e3664726-0a08-417f-975a-ccfb8fe7b505'] } });
const withoutEgg = await client.searchRecipes(undefined, 3, { filter: { exclude_ingredients: ['e3664726-0a08-417f-975a-ccfb8fe7b505'] } });
ok('foods narrow the catalogue', withEgg.total > 0 && withEgg.total < withoutEgg.total, `${withEgg.total} with, ${withoutEgg.total} without`);
const filtersBefore = await client.listRecipeFilters();
ok('saved filters', filtersBefore.every(f => f.filter_id && f.name), `${filtersBefore.length} saved`);
const modified = await client.listModifiedRecipes(5, 0);
ok('modified recipes', modified.total >= 0 && modified.items.every(r => r.original_slug), `${modified.total} modified`);

section('Diary reading');
const day = await client.getDay(today);
ok('today parses', day.date === today && Array.isArray(day.meals), `${sum(day)} entries, goal ${day.goals?.kcal} kcal`);
const range = await client.getDays(shiftDate(today, -6), today);
ok('7-day range, both end days', range.length === 7 && range[0].date === shiftDate(today, -6) && range[6].date === today, range.map(o => o.status[0]).join(' '));
const long = await client.getDays(shiftDate(today, -13), today);
const ranked = rankNutrient(long, 'protein', 3);
console.log('   top protein:', ranked.ranking.map(i => `${i.name} ${i.total} g`).join(' | ') || '(no filled days)');
ok('csv export', entriesToCsv(long).csv.startsWith('date,meal,type,name'));
const body = await client.getBodyRecords(shiftDate(today, -60), today);
ok('body records', Array.isArray(body), `${body.length} records`);
try {
  const stats = await client.getStats(14, today);
  ok('stats (Premium)', Array.isArray(stats.days), `${stats.days.length} days with data; avg ${summarizeStats(stats.days, today).average.kcal} kcal`);
} catch (e) {
  ok('stats (Premium)', /Premium/.test(String(e.message)), String(e.message));
}
const profile = await client.getProfileGoals();
ok('profile goals', profile.default_goals !== null || profile.plan === null, `goal ${profile.goal}, plan ${profile.plan?.name}`);
ok('profile leaks no personal field', !/@|birth|street/i.test(JSON.stringify(profile)));
const saved = await client.listSavedMeals(5, 0);
ok('saved meals', saved.total >= 0, `${saved.total} saved`);

if (!WRITE) {
  console.log(`\n${failures === 0 ? 'ALL PASSED' : failures + ' FAILED'} (read-only; run with --write to exercise the write paths)`);
  process.exit(failures === 0 ? 0 : 1);
}

// ------------------------------------------------------------------ writes
section('Choosing empty test days');
let testDay = null;
for (let n = 30; n < 90 && testDay === null; n += 2) {
  const a = shiftDate(today, n);
  const b = shiftDate(a, 1);
  const [da, db] = [await client.getDay(a), await client.getDay(b)];
  if (!da.exists && !db.exists) testDay = a;
}
if (testDay === null) {
  console.error('No two consecutive empty days found 30-90 days ahead; refusing to write.');
  process.exit(2);
}
const testDay2 = shiftDate(testDay, 1);
console.log(`test days: ${testDay} and ${testDay2}`);

let ownFoodId = null;
let ownName = '';
let savedMealId = null;
let filterId = null;
let ownRecipeId = null;
// A recipe already used in the diary is saved as a NEW recipe (new id and slug) when it is changed, and the old version is hidden from the lists but still there.
const recipeVersionIds = new Set();
// Ctrl-C must not leave the test days behind: turn it into a normal exception path so `finally` runs.
process.on('SIGINT', () => {
  interrupted = true;
  console.error('\nInterrupted - finishing the current request, then cleaning up...');
});
try {
  section('Logging food');
  const eggPiece = eggs.items.find(f => f.unit === 'piece');
  if (eggPiece) {
    const r = await client.logFood({ foodId: eggPiece.food_id, amount: 2, unit: 'piece', date: testDay, mealType: 'Breakfast' });
    ok('log 2 pieces creates the meal and the entry', r.created_meal && r.entry.amount === 2 && r.entry.unit === 'piece', `${r.entry.nutrients.kcal} kcal`);
    let refused = false;
    try {
      await client.logFood({ foodId: eggPiece.food_id, amount: 100, unit: 'g', date: testDay, mealType: 'Breakfast' });
    } catch {
      refused = true;
    }
    ok('a unit that does not match the food is refused', refused);
    const r2 = await client.logFood({ foodId: eggPiece.food_id, portions: 1, date: testDay, mealType: 'Breakfast' });
    ok('portions resolve to the default portion', r2.entry.amount === (eggPiece.portion_size ?? 1) && !r2.created_meal);
    if (sliced) {
      const slice = sliced.servings.find(s => s.serving === 'slice');
      const r3 = await client.logFood({ foodId: sliced.food_id, serving: 'slice', count: 2, date: testDay, mealType: 'Breakfast' });
      ok('two slices are saved as their weight', r3.entry.amount === Math.round(slice.amount * 20) / 10, `${r3.entry.amount} g`);
      await client.deleteEntry(testDay, r3.entry.entry_id);
    }
    const d1 = await client.getDay(testDay);
    ok('both lines are in one meal', d1.meals.length === 1 && d1.meals[0].entries.length === 2);

    section('Update, move, delete');
    const up = await client.updateEntry({ date: testDay, entryId: r.entry.entry_id, amount: 3, unit: 'piece' });
    ok('amount changed and nutrients rescaled', up.entry.amount === 3 && up.entry.nutrients.kcal > r.entry.nutrients.kcal);
    const mv = await client.updateEntry({ date: testDay, entryId: r.entry.entry_id, mealType: 'Lunch' });
    ok('moved to Lunch', mv.moved_to === 'Lunch');
    const d2 = await client.getDay(testDay);
    ok('Lunch holds the line, Breakfast the other', d2.meals.find(m => m.meal_type === 'Lunch')?.entries.length === 1 && d2.meals.find(m => m.meal_type === 'Breakfast')?.entries.length === 1);
    const del = await client.deleteEntry(testDay, r2.entry.entry_id);
    ok('delete confirms and removes the now-empty meal', del.remaining_entries === 1 && (await client.getDay(testDay)).meals.every(m => m.meal_type !== 'Breakfast'));
  } else {
    console.log('SKIP  no piece-measured egg in the search results');
  }

  section('Drinks and water');
  const beer = (await client.searchFoods('pivo', 30)).items.find(f => f.unit === 'ml' && f.sub_food_category && DRINK_CATEGORIES.has(f.sub_food_category));
  if (beer) {
    const amount = 250;
    const d = await client.logFood({ foodId: beer.food_id, amount, unit: beer.unit, date: testDay, mealType: 'Dinner' });
    const after = await client.getDay(testDay);
    const log = after.water_logs.find(w => w.entry_id === d.entry.entry_id);
    ok('a drink writes its water log', !!log && log.amount_ml === Math.round(amount), `${beer.name}`);
    await client.updateEntry({ date: testDay, entryId: d.entry.entry_id, amount: amount + 50, unit: beer.unit });
    const upd = (await client.getDay(testDay)).water_logs.find(w => w.entry_id === d.entry.entry_id);
    ok('the water log follows a new amount', upd?.amount_ml === Math.round(amount + 50));
    await client.deleteEntry(testDay, d.entry.entry_id);
    ok('deleting the drink removes its water log', !(await client.getDay(testDay)).water_logs.some(w => w.entry_id === d.entry.entry_id));
  } else {
    console.log('SKIP  no drink found');
  }
  const w = await client.logWater({ date: testDay, amountMl: 200 });
  ok('plain water log', (await client.getDay(testDay)).water_logs.some(x => x.water_log_id === w.water_log_id));
  await client.deleteWaterLog(testDay, w.water_log_id);
  ok('plain water log deleted', !(await client.getDay(testDay)).water_logs.some(x => x.water_log_id === w.water_log_id));

  section('Own food, recipe, note');
  ownName = `ZZ nagram-mcp smoke ${Date.now()}`;
  const created = await client.createOwnFood({ name: ownName, unit: 'piece', kcal: 100, protein: 5, carbohydrates: 10, fat: 2 });
  ownFoodId = created.food.food_id;
  ok('own food created', created.food.is_own && !created.reused, `${created.food.status}`);
  ok('an identical own food is reused', (await client.createOwnFood({ name: ownName.toUpperCase(), unit: 'piece', kcal: 100, protein: 5, carbohydrates: 10, fat: 2 })).reused);
  const custom = await client.logFood({ foodId: ownFoodId, amount: 1, unit: 'piece', date: testDay, mealType: 'Snack' });
  ok('own food logged', custom.entry.nutrients.kcal === 100);
  const lr = await client.logRecipe({ recipe: recipe.recipe_id, portions: 1.5, date: testDay, mealType: 'Dinner' });
  ok('recipe logged, nutrition scales with portions', lr.entry.kind === 'recipe' && lr.entry.amount === 1.5, `${lr.entry.nutrients.kcal} kcal`);
  const lr2 = await client.updateEntry({ date: testDay, entryId: lr.entry.entry_id, portions: 2 });
  ok('recipe portions updated', lr2.entry.amount === 2);
  await client.setNote(testDay, 'smoke test');
  ok('note set', (await client.getDay(testDay)).note === 'smoke test');

  section('Saved meals (own recipes)');
  const eggForMeal = eggs.items.find(f => f.unit === 'piece');
  if (eggForMeal) {
    const before = (await client.listSavedMeals(50, 0)).total;
    const sm = await client.createSavedMeal({ name: 'ZZ nagram-mcp smoke meal', description: 'test', mealType: 'Lunch', items: [{ foodId: eggForMeal.food_id, amount: 2, unit: 'piece' }, { foodId: ownFoodId, amount: 1, unit: 'piece' }] });
    savedMealId = sm.meal_id;
    ok('saved meal created with both foods', sm.entries.length === 2 && sm.name === 'ZZ nagram-mcp smoke meal', `${sm.totals.kcal} kcal`);
    ok('it shows in the saved list', (await client.listSavedMeals(50, 0)).total === before + 1);
    ok('the scratch day is gone', !(await client.getDay('2099-12-31', { fresh: true })).exists);
    const reordered = await client.reorderSavedMeals([savedMealId]);
    ok('reordered to the front', reordered[0].meal_id === savedMealId && (await client.listSavedMeals(50, 0)).items[0]?.meal_id === savedMealId);
    const lg = await client.logSavedMeal({ mealId: savedMealId, date: testDay, mealType: 'Late_snack' });
    ok('it can be logged into a day', lg.entries.length === 2);
    const del = await client.deleteSavedMeal(savedMealId);
    savedMealId = null;
    ok('and deleted again, the logged lines stay', del.name === 'ZZ nagram-mcp smoke meal' && (await client.listSavedMeals(50, 0)).total === before && (await client.getDay(testDay)).meals.some(m => m.meal_type === 'Late_snack'));
  }

  section('Saved recipe filters');
  const fname = `ZZ nagram-mcp smoke filter ${Date.now()}`;
  const sf = await client.saveRecipeFilter({ name: fname, criteria: { meal_types: ['Dinner'], time_max: 40, kcal_max: 500, order_by: 'protein', order_direction: 'desc' } });
  filterId = sf.filter_id;
  ok('saved filter reads back the same', sf.name === fname && sf.criteria.time_max === 40 && sf.criteria.kcal_max === 500 && sf.criteria.order_direction === 'desc' && sf.criteria.meal_types?.[0] === 'Dinner', JSON.stringify(sf.criteria));
  ok('it is in the list', (await client.listRecipeFilters()).length === filtersBefore.length + 1);
  const viaFilter = await client.getRecipeFilter(fname.toUpperCase());
  const sres = await client.searchRecipes(undefined, 5, { filter: viaFilter.criteria });
  ok('searching with it respects its limits', sres.items.length > 0 && sres.items.every(r => r.per_portion.kcal <= 500 && (r.time_minutes ?? 0) <= 40));
  const nf = await client.saveRecipeFilter({ filterId, criteria: { dietary_preference: 'Vegetarian', order_by: 'newest' } });
  ok('replaced: new criteria, old ones gone, name kept', nf.name === fname && nf.criteria.dietary_preference === 'Vegetarian' && nf.criteria.order_by === 'newest' && nf.criteria.order_direction === 'desc' && nf.criteria.kcal_max === undefined);
  await client.deleteRecipeFilter(filterId);
  filterId = null;
  ok('deleted again', (await client.listRecipeFilters()).length === filtersBefore.length);

  section('Own recipes');
  // Catalogue foods only: a food that was ever used in a recipe can no longer be deleted by the site, so an own test food must not be.
  const gramFood = eggs.items.find(f => f.unit === 'g');
  if (eggForMeal && gramFood) {
    const beforeR = (await client.listMyRecipes(50, 0)).total;
    const rec = await client.createRecipe({ name: 'ZZ nagram-mcp smoke recipe', portions: 2, timeMinutes: 10, ingredients: [{ foodId: eggForMeal.food_id, amount: 4, unit: 'piece' }, { foodId: gramFood.food_id, amount: 200, unit: 'g' }], steps: ['Step one.', 'Step two.'], difficulty: 'Easy', mealTypes: ['Lunch'] });
    // The slug is what stays the same: the site gives a recipe that was used in the diary a new id when it is changed.
    ownRecipeId = rec.slug;
    recipeVersionIds.add(rec.recipe_id);
    ok('recipe created: per-portion nutrition, steps kept', rec.ideal_portions === 2 && rec.steps.length === 2 && rec.ingredients.length === 2 && rec.per_portion.kcal > 0, `${rec.per_portion.kcal} kcal/portion, ${rec.status}`);
    ok('it shows under "mine"', (await client.listMyRecipes(50, 0)).total === beforeR + 1);
    ok('catalogue search does not show it (Pending)', !(await client.searchRecipes('ZZ nagram-mcp smoke', 5)).items.some(r => r.slug === ownRecipeId));
    const lr1 = await client.logRecipe({ recipe: rec.slug, portions: 1, date: testDay, mealType: 'Dinner' });
    ok('it can be logged', lr1.entry.nutrients.kcal === rec.per_portion.kcal);
    const up = await client.updateRecipe(rec.slug, { name: 'ZZ nagram-mcp smoke recipe 2', timeMinutes: 20 });
    ownRecipeId = up.slug;
    recipeVersionIds.add(up.recipe_id);
    ok('renaming keeps ingredients and steps', up.name.endsWith('recipe 2') && up.ingredients.length === 2 && up.steps.length === 2 && up.time_minutes === 20);
    section('Recipes in grams');
    const est = await client.weightOf(up);
    ok('an own recipe with no set weight gets an estimate', est?.source === 'estimated' && est.grams_per_portion > 0, `${est?.grams_per_portion} g/portion`);
    const withWeight = await client.updateRecipe(up.slug, { finishedWeightGrams: 300 });
    ownRecipeId = withWeight.slug;
    recipeVersionIds.add(withWeight.recipe_id);
    ok('the weight of the cooked dish is stored per portion', withWeight.grams_per_portion === 150 && withWeight.ingredients.length === 2 && withWeight.steps.length === 2);
    const wr = await client.weightOf(withWeight);
    ok('weight, total and nutrition per 100 g', wr.source === 'recipe' && wr.total_grams === 300 && Math.abs(wr.per_100g.kcal - withWeight.per_portion.kcal * 100 / 150) < 0.15, `${wr.per_100g.kcal} kcal/100 g`);
    const lg = await client.logRecipe({ recipe: withWeight.slug, grams: 225, date: testDay, mealType: 'Late_snack' }); // the site refuses one recipe twice in one meal; Snack is left to the copy check below
    ok('225 g logs as 1.5 portions with the grams kept', lg.entry.amount === 1.5 && lg.entry.recipe.cooked_grams === 225 && Math.abs(lg.entry.nutrients.kcal - 1.5 * withWeight.per_portion.kcal) < 0.3, `${lg.entry.nutrients.kcal} kcal`);
    const back = (await client.getDay(testDay, { fresh: true })).meals.flatMap(m => m.entries).find(e => e.entry_id === lg.entry.entry_id);
    ok('the day returns both units and the recipe', back?.recipe.cooked_grams === 225 && back.recipe.grams_per_portion === 150 && back.recipe.slug === withWeight.slug);
    const ug = await client.updateEntry({ date: testDay, entryId: lg.entry.entry_id, grams: 75 });
    ok('changed to 75 g = 0.5 portion', ug.entry.amount === 0.5 && ug.entry.recipe.cooked_grams === 75);
    const up2 = await client.updateEntry({ date: testDay, entryId: lg.entry.entry_id, portions: 2 });
    ok('portions change keeps the gram label in step', up2.entry.amount === 2 && up2.entry.recipe.cooked_grams === 300);
    const cat = await client.getRecipe(rs.items[0].slug);
    const catW = await client.weightOf(cat);
    ok('a catalogue recipe has a set or estimated weight (or says it has none)', catW === null || catW.grams_per_portion > 0, catW ? `${catW.source}, ${catW.grams_per_portion} g/portion` : 'none');
    const cleared = await client.updateRecipe(withWeight.slug, { finishedWeightGrams: null });
    ownRecipeId = cleared.slug;
    recipeVersionIds.add(cleared.recipe_id);
    ok('the weight can be removed again', cleared.grams_per_portion === null);
    let refusedCat = false;
    try {
      await client.deleteRecipe(rs.items[0].slug);
    } catch {
      refusedCat = true;
    }
    ok('a catalogue recipe cannot be deleted', refusedCat);
    await client.deleteRecipe(ownRecipeId);
    ownRecipeId = null;
    ok('deleted again, the logged line stays', (await client.listMyRecipes(50, 0)).total === beforeR && (await client.getDay(testDay)).meals.some(m => m.meal_type === 'Dinner' && m.entries.some(e => e.kind === 'recipe')));
  }

  section('Copy');
  let refused = false;
  try {
    await client.copyDay({ date: testDay, toDate: testDay2, replace: false });
    await client.copyDay({ date: testDay, toDate: testDay2, replace: false });
  } catch {
    refused = true;
  }
  ok('copy_day onto a day with entries is refused without replace', refused);
  const cd = await client.copyDay({ date: testDay, toDate: testDay2, replace: true });
  ok('copy_day with replace overwrites instead of doubling', cd.entries === sum(await client.getDay(testDay)) && sum(await client.getDay(testDay2)) === cd.entries, `${cd.entries} entries`);
  const cm = await client.copyMeal({ date: testDay, mealType: 'Snack', toDate: testDay2, toMealType: 'Late_snack', replace: false });
  ok('copy_meal into another slot', cm.entries.length === 1 && (await client.getDay(testDay2)).meals.some(m => m.meal_type === 'Late_snack'));

  section('Goals on the test day only');
  const before = await client.getDay(testDay);
  const baseSalt = before.goals?.salt ?? (await client.getProfileGoals()).default_goals?.salt ?? 5;
  const g = await client.updateGoals({ date: testDay, values: { salt: baseSalt + 1 }, futureDays: false });
  ok('goal changed for that day only', (await client.getDay(testDay)).goals?.salt === baseSalt + 1 && g.applied_to.length === 1, g.applied_to.join(', '));
} finally {
  section('Clean-up');
  for (const d of [testDay, testDay2]) {
    try {
      await client.deleteDay(d);
    } catch (e) {
      ok(`delete ${d}`, false, String(e.message));
    }
  }
  if (ownRecipeId) {
    try {
      await client.deleteRecipe(ownRecipeId);
    } catch (e) {
      ok('delete test recipe', false, String(e.message));
    }
  }
  // Old versions of the test recipe are hidden from the lists, so they are deleted by id (the days that used them are gone by now).
  for (const id of recipeVersionIds) {
    try {
      await client.ok(`/recipe/${id}`, { method: 'DELETE' }, [404]);
    } catch (e) {
      ok('delete old test recipe version', false, String(e.message));
    }
  }
  if (filterId) {
    try {
      await client.deleteRecipeFilter(filterId);
    } catch (e) {
      ok('delete test filter', false, String(e.message));
    }
  }
  if (savedMealId) {
    try {
      await client.deleteSavedMeal(savedMealId);
    } catch (e) {
      ok('delete saved test meal', false, String(e.message));
    }
  }
  if (ownFoodId) {
    try {
      await client.deleteOwnFood(ownFoodId);
    } catch (e) {
      ok('delete own test food', false, String(e.message));
    }
  }
  const [a, b] = [await client.getDay(testDay), await client.getDay(testDay2)];
  ok('both test days are empty again', !a.exists && !b.exists);
  ok('the test own food is gone', !(await client.listOwnFoods(ownName || 'zz nagram-mcp smoke', 25, 0)).items.some(f => f.name === ownName));
}

console.log(`\n${failures === 0 ? 'ALL PASSED' : failures + ' FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
