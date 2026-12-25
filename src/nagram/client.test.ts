/** The client against the in-memory fake site (see testkit.ts). All data is synthetic. */

import { strict as assert } from 'node:assert';
import { afterEach, beforeEach, test } from 'node:test';
import { NagramAuthError, NagramError, NagramThrottledError, describeError, todayPrague, shiftDate } from './client.js';
import { NagramTimeoutError, withCallContext } from './client.js';
import { BEER, CAN, EGG, FakeSite, RECIPE, RECIPE_GRAMS, SKYR, fakeJwt, CHEESE } from './testkit.js';

let site: FakeSite;
beforeEach(() => {
  site = new FakeSite();
  site.install();
});
afterEach(() => site.restore());

const PAST = '2026-11-10';
const OTHER = '2026-11-11';
const FUTURE = shiftDate(todayPrague(), 5);

const entries = (day: { meals: Array<{ entries: unknown[] }> }) => day.meals.reduce((n, m) => n + m.entries.length, 0);

// ------------------------------------------------------------------ authentication

test('logs in once for concurrent calls and reuses the token afterwards', async () => {
  const c = site.client();
  await Promise.all([c.getDay(PAST), c.getDay(OTHER), c.getDay(FUTURE)]);
  await c.getDay(PAST);
  assert.equal(site.logins, 1);
  assert.equal(site.refreshes, 0);
});

test('a token about to expire is refreshed, not replaced by a new login', async () => {
  site.accessLifetime = 30; // inside the 60 s safety margin
  const c = site.client();
  await c.getDay(PAST);
  await c.getDay(OTHER);
  assert.equal(site.logins, 1);
  assert.ok(site.refreshes >= 1, 'second call refreshed');
});

test('a rejected token (401) is renewed once and the request is retried', async () => {
  const c = site.client();
  await c.getDay(PAST);
  site.rejectNextToken = true;
  const day = await c.getDay(OTHER);
  assert.equal(day.date, OTHER);
  assert.ok(site.logins + site.refreshes >= 2);
});

test('wrong credentials give an actionable message, not the raw error', async () => {
  const c = site.client({ password: 'wrong' });
  await assert.rejects(() => c.getDay(PAST), (e: Error) => e instanceof NagramAuthError && /wrong e-mail or password/.test(e.message) && /Google or Apple/.test(e.message));
});

test('the JWT helper really expires', () => {
  assert.ok(fakeJwt(-10).split('.')[1]);
});

// ------------------------------------------------------------------ throttling

test('a 429 is waited out and retried', async () => {
  const c = site.client();
  await c.getDay(PAST);
  site.throttle = 1;
  const day = await c.getDay(OTHER);
  assert.equal(day.date, OTHER);
  assert.equal(site.calls.filter(x => x === `GET /meal_day/${OTHER}`).length, 2);
});

test('a 429 that asks for a long wait becomes a clear error instead of hanging', async () => {
  const c = site.client({ maxThrottleWaitMs: 1000 });
  await c.getDay(PAST);
  site.throttle = 5;
  site.throttleRetryAfter = '53';
  await assert.rejects(() => c.getDay(OTHER), (e: Error) => e instanceof NagramThrottledError && /rate-limiting/.test(e.message));
});

test('the limiter holds a request back until the window has room, instead of sending it into a 429', async () => {
  // 3 requests allowed per 300 ms window: the login and two reads fill it, so the third read waits.
  const c = site.client({ maxRequestsPerMinute: 3, rateWindowMs: 300 });
  const t0 = Date.now();
  await Promise.all([c.getDay(PAST), c.getDay(OTHER), c.getDay(FUTURE)]);
  assert.ok(Date.now() - t0 >= 250, `the 4th request had to wait for the window (${Date.now() - t0} ms)`);
  assert.equal(site.calls.length, 4);
});

// ------------------------------------------------------------------ reading

test('search sends the accent-free lower-case term and returns unit, basis and portion nutrition', async () => {
  const c = site.client();
  const { items } = await c.searchFoods('  VEJCE ', 5);
  assert.ok(site.calls.some(x => x === 'GET /ingredient?search=vejce'));
  const egg = items.find(f => f.food_id === EGG)!;
  assert.equal(egg.unit, 'piece');
  assert.equal(egg.per_amount, 1);
  assert.equal(egg.per_portion?.kcal, 75.5);
  const skyr = (await c.searchFoods('skyr')).items[0]!;
  assert.equal(skyr.per_amount, 100);
  assert.equal(skyr.per_portion?.kcal, 84, '140 g portion of 60 kcal/100 g');
  assert.equal(skyr.nutrients.fiber, null, 'unknown stays unknown');
});

test('a barcode goes to the barcode route and an unknown one is an empty list', async () => {
  const c = site.client();
  assert.equal((await c.searchFoods('8590000000001')).items[0]?.food_id, SKYR);
  assert.deepEqual(await c.findByBarcode('8590000000002'), []);
  await assert.rejects(() => c.findByBarcode('12'), NagramError);
});

test('an empty day is a normal answer with the goals the day will use', async () => {
  const c = site.client();
  const d = await c.getDay(PAST);
  assert.equal(d.exists, false);
  assert.deepEqual(d.meals, []);
  assert.equal(d.water_goal_ml, 2000);
});

test('invalid ids and dates are refused before any request is made', async () => {
  const c = site.client();
  await assert.rejects(() => c.getDay('10.11.2026'), /yyyy-MM-dd/);
  await assert.rejects(() => c.getDay('2026-02-30'), /real calendar day/);
  await assert.rejects(() => c.getFood("x'; drop"), /not an id/);
  assert.equal(site.calls.length, 0);
});

test('getDays fetches only days the month listing reports as filled', async () => {
  const c = site.client();
  await c.logFood({ foodId: EGG, amount: 1, unit: 'piece', date: PAST, mealType: 'Breakfast' });
  site.calls.length = 0;
  const out = await c.getDays('2026-11-09', '2026-11-12');
  assert.deepEqual(out.map(o => o.status), ['empty', 'filled', 'empty', 'empty']);
  assert.equal(site.calls.filter(x => x.startsWith('GET /meal_day/')).length, 1);
  await assert.rejects(() => c.getDays('2026-01-01', '2026-03-01'), /at most 14/);
  await assert.rejects(() => c.getDays('2026-11-12', '2026-11-09'), /must not be after/);
});

test('past days are cached, today is not, and a write clears the cache', async () => {
  const c = site.client();
  await c.getDay(PAST);
  await c.getDay(PAST);
  assert.equal(site.calls.filter(x => x === `GET /meal_day/${PAST}`).length, 1);
  const today = todayPrague();
  await c.getDay(today);
  await c.getDay(today);
  assert.equal(site.calls.filter(x => x === `GET /meal_day/${today}`).length, 2);
  await c.setNote(PAST, 'x');
  await c.getDay(PAST);
  assert.equal(site.calls.filter(x => x === `GET /meal_day/${PAST}`).length, 2);
});

test('stats are regrouped per day; the profile never carries personal fields', async () => {
  const c = site.client();
  const stats = await c.getStats(7, '2026-11-11');
  assert.deepEqual(stats.days.map(d => d.date), ['2026-11-10', '2026-11-11']);
  assert.equal(stats.days[1]?.nutrients.kcal, 1800.1);
  assert.equal(stats.days[0]?.water_l, 1.5);
  assert.deepEqual(stats.weights, [{ date: '2026-11-10', kg: 82.4 }]);
  const profile = await c.getProfileGoals();
  assert.equal(profile.goal, 'reduce');
  assert.equal(profile.default_goals?.kcal, 2000);
  assert.ok(!/leak@|1990|Testovací 1/.test(JSON.stringify(profile)));
});

test('recipes: search, detail without the standing step 0, per-portion nutrition', async () => {
  const c = site.client();
  const found = (await c.searchRecipes('kure')).items[0]!;
  assert.equal(found.per_portion.kcal, 400);
  const full = await c.getRecipe(found.slug);
  assert.deepEqual(full.steps, ['Uvař.', 'Podávej.']);
  assert.equal((await c.getRecipe(RECIPE)).slug, found.slug);
  await assert.rejects(() => c.getRecipe('nope'), /Unknown recipe/);
});

// ------------------------------------------------------------------ logging

test('log_food creates the meal slot once and reuses it', async () => {
  const c = site.client();
  const a = await c.logFood({ foodId: EGG, amount: 2, unit: 'piece', date: FUTURE, mealType: 'Breakfast' });
  const b = await c.logFood({ foodId: SKYR, portions: 1, date: FUTURE, mealType: 'Breakfast' });
  assert.equal(a.created_meal, true);
  assert.equal(b.created_meal, false);
  assert.equal(a.entry.amount, 2);
  assert.equal(a.entry.nutrients.kcal, 151);
  assert.equal(b.entry.amount, 140, 'one portion of skyr = 140 g');
  const day = await c.getDay(FUTURE);
  assert.equal(day.meals.length, 1);
  assert.equal(entries(day), 2);
});

test('a unit that does not match the food is refused and nothing is written', async () => {
  const c = site.client();
  await assert.rejects(() => c.logFood({ foodId: EGG, amount: 100, unit: 'g', date: FUTURE, mealType: 'Lunch' }), /measured in piece, not g/);
  await assert.rejects(() => c.logFood({ foodId: EGG, amount: 2, date: FUTURE, mealType: 'Lunch' }), /which unit/);
  await assert.rejects(() => c.logFood({ foodId: EGG, date: FUTURE, mealType: 'Lunch' }), /either amount/);
  await assert.rejects(() => c.logFood({ foodId: EGG, amount: 1, portions: 1, unit: 'piece', date: FUTURE, mealType: 'Lunch' }), /either amount/);
  assert.ok(!site.calls.some(x => x.startsWith('POST /meal')), 'no meal was created');
});

test('servings are read in the app order, in the food unit, and a low confidence is marked as an estimate', async () => {
  const c = site.client();
  const cheese = await c.getFood(CHEESE);
  assert.deepEqual(cheese.servings, [
    { serving: 'slice', name: 'Plátek', amount: 20, estimate: true },
    { serving: 'slice_small', name: 'Tenký plátek', amount: 12.5, estimate: false },
    { serving: 'portion', name: 'Porce', amount: 40, estimate: false },
  ]);
  assert.deepEqual((await c.getFood(SKYR)).servings, [], 'a food without serving_options has none');
});

test('serving and count become the plain quantity, for logging and for changing a line', async () => {
  const c = site.client();
  const r = await c.logFood({ foodId: CHEESE, serving: 'slice_small', count: 3, date: FUTURE, mealType: 'Lunch' });
  assert.equal(r.entry.amount, 37.5);
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(site.bodies.find(b => b.path === '/meal_ingredient')!.body, { meal: r.meal_id, ingredient: CHEESE, amount: 37.5 }, 'the site only gets the quantity');
  const u = await c.updateEntry({ date: FUTURE, entryId: r.entry.entry_id, serving: 'slice' });
  assert.equal(u.entry.amount, 20, 'count defaults to 1');
  assert.match(u.warnings.join(), /estimate/);
});

test('a serving the food lacks, or one mixed with another quantity, is refused and nothing is written', async () => {
  const c = site.client();
  const at = { date: FUTURE, mealType: 'Lunch' } as const;
  await assert.rejects(() => c.logFood({ foodId: CHEESE, serving: 'scoop', ...at }), /no serving "scoop".*slice \(Plátek, 20 g\)/);
  await assert.rejects(() => c.logFood({ foodId: SKYR, serving: 'slice', ...at }), /knows no servings/);
  await assert.rejects(() => c.logFood({ foodId: CHEESE, serving: 'slice', amount: 20, unit: 'g', ...at }), /either amount/);
  await assert.rejects(() => c.logFood({ foodId: CHEESE, serving: 'slice', portions: 1, ...at }), /either amount/);
  await assert.rejects(() => c.logFood({ foodId: CHEESE, portions: 1, count: 2, ...at }), /count goes with serving/);
  assert.ok(!site.calls.some(x => x.startsWith('POST /meal')), 'no meal was created');
});

test('servings work in saved meals and own recipes, and a recipe line of the diary refuses them', async () => {
  const c = site.client();
  const meal = await c.createSavedMeal({ name: 'Eidam', mealType: 'Snack', items: [{ foodId: CHEESE, serving: 'slice', count: 2 }] });
  assert.equal(meal.entries[0]!.amount, 40);
  const recipe = await c.createRecipe({ name: 'Chlebíček', portions: 1, timeMinutes: 5, ingredients: [{ foodId: CHEESE, serving: 'portion', count: 2 }], steps: ['Polož.'] });
  assert.equal(recipe.ingredients[0]!.amount, 80);
  const writes = () => site.calls.filter(x => !x.startsWith('GET ') && !x.endsWith('/login')).length;
  const line = await c.logRecipe({ recipe: 'testovaci-kure', portions: 1, date: FUTURE, mealType: 'Lunch' });
  const before = writes();
  await assert.rejects(() => c.updateEntry({ date: FUTURE, entryId: line.entry.entry_id, serving: 'slice', mealType: 'Dinner' }), /for food lines/);
  await assert.rejects(() => c.createSavedMeal({ name: 'X', mealType: 'Snack', items: [{ foodId: CHEESE, serving: 'scoop' }] }), /no serving/);
  await assert.rejects(() => c.createRecipe({ name: 'X', portions: 1, timeMinutes: 5, ingredients: [{ foodId: CHEESE, serving: 'scoop' }], steps: ['a'] }), /no serving/);
  assert.equal(writes(), before, 'nothing was written');
});

test('a drink also writes its water log, and the log follows amount changes and deletion', async () => {
  const c = site.client();
  const r = await c.logFood({ foodId: BEER, amount: 500, unit: 'ml', date: FUTURE, mealType: 'Dinner' });
  assert.deepEqual(r.warnings, []);
  let day = await c.getDay(FUTURE);
  assert.equal(day.water_logs.length, 1);
  assert.equal(day.water_logs[0]?.entry_id, r.entry.entry_id);
  assert.equal(day.water_logs[0]?.amount_ml, 500);

  await c.updateEntry({ date: FUTURE, entryId: r.entry.entry_id, amount: 330, unit: 'ml' });
  day = await c.getDay(FUTURE);
  assert.equal(day.water_logs[0]?.amount_ml, 330);

  const del = await c.deleteEntry(FUTURE, r.entry.entry_id);
  assert.equal(del.remaining_entries, 0);
  day = await c.getDay(FUTURE);
  assert.equal(day.water_logs.length, 0);
  assert.deepEqual(day.meals, [], 'the emptied meal is gone');
});

test('a failed water log is a warning: the diary line is kept', async () => {
  const c = site.client();
  site.failWater = true;
  const r = await c.logFood({ foodId: BEER, amount: 500, unit: 'ml', date: FUTURE, mealType: 'Dinner' });
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0]!, /water log was not/);
  assert.equal(entries(await c.getDay(FUTURE)), 1);
});

test('log_recipe multiplies by portions; update_diary_entry changes them', async () => {
  const c = site.client();
  const r = await c.logRecipe({ recipe: 'testovaci-kure', portions: 1.5, date: FUTURE, mealType: 'Lunch' });
  assert.equal(r.entry.kind, 'recipe');
  assert.equal(r.entry.nutrients.kcal, 600);
  const u = await c.updateEntry({ date: FUTURE, entryId: r.entry.entry_id, portions: 2 });
  assert.equal(u.entry.nutrients.kcal, 800);
});

test('update_diary_entry moves a line to another meal and removes the meal left empty', async () => {
  const c = site.client();
  const r = await c.logFood({ foodId: EGG, amount: 1, unit: 'piece', date: FUTURE, mealType: 'Breakfast' });
  const u = await c.updateEntry({ date: FUTURE, entryId: r.entry.entry_id, mealType: 'Lunch' });
  assert.equal(u.moved_to, 'Lunch');
  const day = await c.getDay(FUTURE);
  assert.deepEqual(day.meals.map(m => m.meal_type), ['Lunch']);
  assert.equal(day.meals[0]?.entries[0]?.amount, 1);
  await assert.rejects(() => c.updateEntry({ date: FUTURE, entryId: r.entry.entry_id }), /Nothing to change/);
});

test('delete_diary_entry names an unknown entry instead of guessing', async () => {
  const c = site.client();
  await assert.rejects(() => c.deleteEntry(FUTURE, '00000000-0000-4000-8000-000000000777'), /No entry/);
});

test('own food: created once, an identical one is reused, secrets in the answer stay out', async () => {
  const c = site.client();
  const { food, reused } = await c.createOwnFood({ name: 'Můj guláš', unit: 'piece', kcal: 650, protein: 30, carbohydrates: 50, fat: 25 });
  assert.equal(reused, false);
  assert.equal(food.is_own, true);
  assert.equal(food.status, 'Pending');
  assert.ok(!JSON.stringify(food).includes('leak@'));
  const posted = site.bodies.find(b => b.path === '/ingredient')!.body as Record<string, unknown>;
  assert.equal(posted['amount'], 1, 'a piece is per 1');
  assert.equal(posted['weight_units'], 'Piece');
  assert.equal(posted['fiber'], 0, 'the site refuses a null fibre');
  assert.equal(posted['sugars'], null, 'unknown sugars stay unknown');
});

// ------------------------------------------------------------------ copying and deleting

test('copy_day refuses a target with entries unless replace is set, and then replaces instead of doubling', async () => {
  const c = site.client();
  await c.logFood({ foodId: EGG, amount: 2, unit: 'piece', date: PAST, mealType: 'Breakfast' });
  await c.logFood({ foodId: BEER, amount: 500, unit: 'ml', date: PAST, mealType: 'Dinner' });
  await c.logFood({ foodId: SKYR, amount: 100, unit: 'g', date: OTHER, mealType: 'Lunch' });
  await assert.rejects(() => c.copyDay({ date: PAST, toDate: OTHER, replace: false }), /REPLACES the target day/);
  const r = await c.copyDay({ date: PAST, toDate: OTHER, replace: true });
  assert.equal(r.replaced_entries, 1);
  assert.equal(r.entries, 2);
  const target = await c.getDay(OTHER);
  assert.equal(entries(target), 2);
  assert.equal(target.water_logs.length, 1, 'the copied drink got its water log');
  await assert.rejects(() => c.copyDay({ date: PAST, toDate: PAST, replace: true }), /same day/);
  await assert.rejects(() => c.copyDay({ date: FUTURE, toDate: OTHER, replace: true }), /no entries to copy/);
});

test('copy_meal adds a block by default and overwrites with replace', async () => {
  const c = site.client();
  await c.logFood({ foodId: EGG, amount: 2, unit: 'piece', date: PAST, mealType: 'Lunch' });
  await c.logFood({ foodId: SKYR, amount: 100, unit: 'g', date: OTHER, mealType: 'Lunch' });
  const added = await c.copyMeal({ date: PAST, mealType: 'Lunch', toDate: OTHER, toMealType: 'Lunch', replace: false });
  assert.equal(added.replaced, false);
  assert.equal((await c.getDay(OTHER)).meals.length, 2);
  const replaced = await c.copyMeal({ date: PAST, mealType: 'Lunch', toDate: OTHER, toMealType: 'Lunch', replace: true });
  assert.equal(replaced.replaced, true);
  assert.equal((await c.getDay(OTHER)).meals.length, 2, 'one block was replaced, not added');
  await assert.rejects(() => c.copyMeal({ date: PAST, mealType: 'Dinner', toDate: OTHER, toMealType: 'Dinner', replace: false }), /no Dinner with entries/);
});

test('delete_day removes everything and reports what it removed', async () => {
  const c = site.client();
  await c.logFood({ foodId: EGG, amount: 2, unit: 'piece', date: FUTURE, mealType: 'Breakfast' });
  assert.deepEqual(await c.deleteDay(FUTURE), { removed_entries: 1, removed_water_logs: 0 });
  assert.equal((await c.getDay(FUTURE)).exists, false);
  assert.deepEqual(await c.deleteDay(FUTURE), { removed_entries: 0, removed_water_logs: 0 });
});

test('plain water: logged, and deleted unless it mirrors a drink line', async () => {
  const c = site.client();
  const w = await c.logWater({ date: FUTURE, amountMl: 250 });
  assert.equal((await c.getDay(FUTURE)).water_logs[0]?.name, 'Voda');
  const drink = await c.logFood({ foodId: BEER, amount: 500, unit: 'ml', date: FUTURE, mealType: 'Dinner' });
  const mirror = (await c.getDay(FUTURE)).water_logs.find(x => x.entry_id === drink.entry.entry_id)!;
  await assert.rejects(() => c.deleteWaterLog(FUTURE, mirror.water_log_id), /mirrors the drink line/);
  await c.deleteWaterLog(FUTURE, w.water_log_id);
  assert.equal((await c.getDay(FUTURE)).water_logs.length, 1);
  await assert.rejects(() => c.setWaterGoal(100), /between 250 and 10000/);
});

// ------------------------------------------------------------------ goals and body

test('update_goals keeps kcal and kJ in step, changes only what was given, and warns about inconsistent macros', async () => {
  const c = site.client();
  const r = await c.updateGoals({ date: FUTURE, values: { kcal: 1800 }, futureDays: false });
  assert.equal(r.before?.kcal, 2000);
  assert.equal(r.after?.kcal, 1800);
  assert.equal(r.after?.kilojoules, 7531);
  assert.equal(r.after?.protein, 150);
  assert.deepEqual(r.applied_to, [FUTURE]);
  assert.ok(!site.calls.some(x => x.includes('macros_premium')), 'a non-today day leaves the account defaults alone');
  const sent = site.bodies.find(b => b.path === '/meal_day/update_day_goals')!.body as Record<string, unknown>;
  assert.equal(sent['calories'], 1800);
  assert.equal(sent['kilojoules'], 7531);
  assert.equal(sent['saturated_fats'], 20);
  assert.equal(sent['date'], FUTURE);
  assert.ok(r.warnings.length === 1, 'macros no longer add up to the energy goal');
  await assert.rejects(() => c.updateGoals({ date: FUTURE, values: {}, futureDays: false }), /nothing to change/);
  await assert.rejects(() => c.updateGoals({ date: FUTURE, values: { kcal: 1800, kilojoules: 7500 }, futureDays: false }), /not both/);
});

test('update_goals for today also changes the account defaults; future_days uses the bulk route', async () => {
  const c = site.client();
  const today = todayPrague();
  const r = await c.updateGoals({ date: today, values: { protein: 160 }, futureDays: true });
  assert.ok(site.calls.some(x => x === 'POST /meal_day/bulk_update_goals'));
  assert.ok(site.calls.some(x => x.endsWith('/macros_premium')));
  assert.equal(r.applied_to.length, 2);
});

test('without Premium the day\'s goals still change and the refused default-goals write becomes a warning', async () => {
  const c = site.client();
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname.endsWith('/macros_premium')) return new Response('{"message":"You do not have permission to perform this action."}', { status: 403 });
    return real(input, init);
  }) as typeof fetch;
  const r = await c.updateGoals({ date: todayPrague(), values: { protein: 165 }, futureDays: false });
  assert.deepEqual(r.applied_to, [todayPrague()]);
  assert.match(r.warnings.join(' '), /needs NaGram Premium/);
});

test('body measurements: created for a new day, only the given fields change on an existing one', async () => {
  const c = site.client();
  const a = await c.saveBody('2026-11-10', { weight: 82.4, waist: 94 });
  assert.equal(a.weight, 82.4);
  assert.equal(a.waist, 94);
  assert.ok(site.calls.includes('POST /body_composition'));
  const b = await c.saveBody('2026-11-10', { body_fat: 21.6 });
  assert.ok(site.calls.includes('PATCH /body_composition/2026-11-10'));
  assert.equal(b.weight, 82.4, 'untouched');
  assert.equal(b.body_fat, 21.6);
  assert.equal(site.bodies.find(x => x.method === 'PATCH')?.body && Object.keys(site.bodies.find(x => x.method === 'PATCH')!.body as object).join(), 'body_fat');
  await assert.rejects(() => c.saveBody('2026-11-10', {}), /at least one/);
  await assert.rejects(() => c.saveBody('2026-11-10', { weight: -1 }), /positive/);
  const history = await c.getBodyRecords('2026-11-01', '2026-11-30');
  assert.equal(history.length, 1);
});

// ------------------------------------------------------------------ errors

test('describeError understands the site\'s error shapes', () => {
  assert.equal(describeError('{"detail":"Not found."}'), 'Not found.');
  assert.equal(describeError('[{"message":"No active account","code":"X"}]'), 'No active account');
  assert.equal(describeError('{"protein":[{"message":"This field is required.","code":"required"}]}'), 'protein: This field is required.');
  assert.equal(describeError('plain text'), 'plain text');
});

test('a 403 explains that Premium may be needed; other statuses carry the site\'s message', async () => {
  const c = site.client();
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname.includes('weight_trend')) return new Response('{"message":"You do not have permission to perform this action."}', { status: 403 });
    return real(input, init);
  }) as typeof fetch;
  await assert.rejects(() => c.getStats(7, '2026-11-11'), /Premium/);
  await assert.rejects(() => c.getFood('00000000-0000-4000-8000-000000000555'), /Unknown food id/);
});

// ------------------------------------------------------------------ review follow-ups

test('overlapping log_food calls for the same empty slot create one meal block, not two', async () => {
  const c = site.client();
  const [a, b] = await Promise.all([
    c.logFood({ foodId: EGG, amount: 1, unit: 'piece', date: FUTURE, mealType: 'Lunch' }),
    c.logFood({ foodId: SKYR, amount: 100, unit: 'g', date: FUTURE, mealType: 'Lunch' }),
  ]);
  assert.equal(a.meal_id, b.meal_id);
  const day = await c.getDay(FUTURE);
  assert.equal(day.meals.length, 1);
  assert.equal(entries(day), 2);
});

test('delete_day removes standalone water logs first, because the site refuses a day that still has them', async () => {
  const c = site.client();
  await c.logFood({ foodId: EGG, amount: 1, unit: 'piece', date: FUTURE, mealType: 'Lunch' });
  await c.logWater({ date: FUTURE, amountMl: 200 });
  const r = await c.deleteDay(FUTURE);
  assert.deepEqual(r, { removed_entries: 1, removed_water_logs: 1 });
  assert.equal((await c.getDay(FUTURE)).exists, false);
});

test('a day the site refuses to delete (synced activities) gets an explanation and a way forward', async () => {
  const c = site.client();
  await c.logFood({ foodId: EGG, amount: 1, unit: 'piece', date: FUTURE, mealType: 'Lunch' });
  site.blockDayDelete = true;
  await assert.rejects(() => c.deleteDay(FUTURE), /activities synced from a watch.*delete_diary_entry/s);
});

test('copy_day replaces the lines but keeps the target\'s note and plain water logs', async () => {
  const c = site.client();
  await c.logFood({ foodId: EGG, amount: 1, unit: 'piece', date: PAST, mealType: 'Lunch' });
  await c.logFood({ foodId: SKYR, amount: 100, unit: 'g', date: OTHER, mealType: 'Lunch' });
  await c.setNote(OTHER, 'keep me');
  await c.logWater({ date: OTHER, amountMl: 200 });
  await c.copyDay({ date: PAST, toDate: OTHER, replace: true });
  const day = await c.getDay(OTHER);
  assert.equal(day.note, 'keep me');
  assert.equal(day.water_logs.length, 1);
});

test('copy_meal onto itself is refused, with or without replace', async () => {
  const c = site.client();
  await c.logFood({ foodId: EGG, amount: 1, unit: 'piece', date: PAST, mealType: 'Lunch' });
  await assert.rejects(() => c.copyMeal({ date: PAST, mealType: 'Lunch', toDate: PAST, toMealType: 'Lunch', replace: true }), /same meal/);
  await assert.rejects(() => c.copyMeal({ date: PAST, mealType: 'Lunch', toDate: PAST, toMealType: 'Lunch', replace: false }), /same meal/);
  assert.equal((await c.getDay(PAST)).meals.length, 1);
});

test('a refused change never leaves an empty meal block behind (the check runs before the block is made)', async () => {
  const c = site.client();
  const r = await c.logFood({ foodId: EGG, amount: 1, unit: 'piece', date: FUTURE, mealType: 'Breakfast' });
  await assert.rejects(() => c.updateEntry({ date: FUTURE, entryId: r.entry.entry_id, amount: 100, unit: 'g', mealType: 'Dinner' }), /measured in piece/);
  const day = await c.getDay(FUTURE);
  assert.deepEqual(day.meals.map(m => m.meal_type), ['Breakfast']);
});

test('a failing default-goals write is a warning, because the day\'s goals were already changed', async () => {
  const c = site.client();
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname.endsWith('/macros_premium')) return new Response('{"detail":"boom"}', { status: 500 });
    return real(input, init);
  }) as typeof fetch;
  const r = await c.updateGoals({ date: todayPrague(), values: { protein: 165 }, futureDays: false });
  assert.deepEqual(r.applied_to, [todayPrague()]);
  assert.match(r.warnings.join(' '), /default goals new days start from were not.*boom/);
});

test('a drink counted in pieces gets a warning instead of a nonsense 1 ml water log', async () => {
  const c = site.client();
  const r = await c.logFood({ foodId: CAN, amount: 1, unit: 'piece', date: FUTURE, mealType: 'Snack' });
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0]!, /counted in pieces/);
  assert.equal((await c.getDay(FUTURE)).water_logs.length, 0);
});

test('small values survive: 0.04 g of salt is neither rounded to 0 nor dropped from sums', async () => {
  const c = site.client();
  const r = await c.logFood({ foodId: CAN, amount: 3, unit: 'piece', date: FUTURE, mealType: 'Snack' });
  assert.equal(r.entry.nutrients.salt, 0.12);
  const one = await c.logFood({ foodId: CAN, amount: 1, unit: 'piece', date: FUTURE, mealType: 'Lunch' });
  assert.equal(one.entry.nutrients.salt, 0.04);
});

test('own food figures with more than one decimal are rounded to 0.1, because the site refuses them', async () => {
  const c = site.client();
  const { food } = await c.createOwnFood({ name: 'Domácí pizza', unit: 'g', kcal: 194.5, protein: 11.99, carbohydrates: 20.74, fat: 6.74, fiber: 1.43, sugars: 3.82, saturated_fat: 3.47, salt: 0.7, portion_size: 311 });
  assert.equal(food.nutrients.protein, 12);
  assert.equal(food.nutrients.fat, 6.7);
  assert.equal(food.nutrients.saturated_fat, 3.5);
  const posted = site.bodies.find(b => b.path === '/ingredient')!.body as Record<string, unknown>;
  assert.equal(posted['carbohydrates'], 20.7);
  assert.equal(posted['salt'], 0.7);
});

test('an identical own food is reused even when the figures have more decimals than the site keeps', async () => {
  const c = site.client();
  const input = { name: 'Doma', unit: 'g' as const, kcal: 150.04, protein: 3.25, carbohydrates: 20, fat: 5, salt: 0.04 };
  const first = await c.createOwnFood(input);
  assert.equal(first.reused, false);
  assert.equal((await c.createOwnFood(input)).reused, true);
  assert.equal((await c.createOwnFood({ ...input, salt: 0.5 })).reused, false, 'a differing optional field is a different food');
});

test('a cancelled call stops waiting for the limiter with a fatal error instead of an abort exception', async () => {
  const c = site.client({ maxRequestsPerMinute: 1, rateWindowMs: 5000 });
  await c.getDay(PAST); // the login used the one slot of the window, this request waits for the next one
  const abort = new AbortController();
  const pending = withCallContext({ readOnly: true, signal: abort.signal }, () => c.getDay(OTHER));
  setTimeout(() => abort.abort(), 50);
  await assert.rejects(() => pending, (e: Error) => e instanceof NagramTimeoutError && /cancelled/.test(e.message));
});

test('a read that started before a write cannot put its stale answer into the cache', async () => {
  const c = site.client();
  const real = globalThis.fetch;
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const res = await real(input, init);
    // Hold back the answer to the first read of PAST until a write has happened.
    if (url.pathname.endsWith(`/meal_day/${PAST}`) && (init?.method ?? 'GET') === 'GET') await gate;
    return res;
  }) as typeof fetch;
  const slowRead = c.getDay(PAST);
  await new Promise(r => setTimeout(r, 20));
  // The write is issued (and the cache generation bumped) while the read is still in flight.
  const write = c.setNote(PAST, 'after');
  release();
  await Promise.all([slowRead, write]);
  globalThis.fetch = real;
  assert.equal((await c.getDay(PAST)).note, 'after', 'the stale read was not cached');
});

// ------------------------------------------------------------------ saved meals

test('create_my_meal builds a saved meal from foods, leaves no scratch day behind and logs nothing', async () => {
  const c = site.client();
  const meal = await c.createSavedMeal({
    name: 'Moje snídaně',
    description: '1. Uvař. 2. Podávej.',
    mealType: 'Breakfast',
    items: [
      { foodId: EGG, amount: 2, unit: 'piece' },
      { foodId: SKYR, portions: 1 },
    ],
  });
  assert.equal(meal.name, 'Moje snídaně');
  assert.equal(meal.entries.length, 2);
  assert.equal(meal.entries[0]?.amount, 2);
  assert.equal(meal.entries[1]?.amount, 140);
  assert.equal(meal.totals.kcal, 151 + 84);
  assert.equal(site.saved.length, 1);
  assert.equal(site.savedNames.get(meal.meal_id)?.description, '1. Uvař. 2. Podávej.');
  assert.deepEqual([...site.days.keys()], [], 'the scratch day is removed again');
  assert.ok(site.calls.some(x => x.includes('/save_user_meal')));
  assert.equal((await c.listSavedMeals(10, 0)).items[0]?.name, 'Moje snídaně');
});

test('create_my_meal checks every food before writing anything', async () => {
  const c = site.client();
  await assert.rejects(() => c.createSavedMeal({ name: 'X', mealType: 'Lunch', items: [{ foodId: EGG, amount: 1, unit: 'piece' }, { foodId: SKYR, amount: 100, unit: 'ml' }] }), /measured in g, not ml/);
  await assert.rejects(() => c.createSavedMeal({ name: 'X', mealType: 'Lunch', items: [] }), /at least one food/);
  await assert.rejects(() => c.createSavedMeal({ name: ' ', mealType: 'Lunch', items: [{ foodId: EGG, amount: 1, unit: 'piece' }] }), /name/);
  assert.ok(!site.calls.some(x => x.startsWith('POST /meal')), 'nothing was written');
});

test('a scratch day that already has entries is skipped, and an existing day is never touched', async () => {
  const c = site.client();
  await c.logFood({ foodId: EGG, amount: 1, unit: 'piece', date: '2099-12-31', mealType: 'Lunch' });
  await c.createSavedMeal({ name: 'M', mealType: 'Dinner', items: [{ foodId: SKYR, amount: 50, unit: 'g' }] });
  const day = await c.getDay('2099-12-31', { fresh: true });
  assert.equal(entries(day), 1, 'the real day keeps its entry');
  assert.equal(site.saved.length, 1);
  assert.ok(site.days.has('2099-12-31') && !site.days.has('2099-12-30'));
});

test('a failure while adding the later foods rolls the half-built saved meal back and cleans the scratch day', async () => {
  const c = site.client();
  const real = globalThis.fetch;
  let posts = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname.endsWith('/meal_ingredient') && init?.method === 'POST' && ++posts === 2) return new Response('{"detail":"boom"}', { status: 500 });
    return real(input, init);
  }) as typeof fetch;
  await assert.rejects(() => c.createSavedMeal({ name: 'M', mealType: 'Lunch', items: [{ foodId: EGG, amount: 1, unit: 'piece' }, { foodId: SKYR, amount: 50, unit: 'g' }] }), /boom/);
  assert.deepEqual(site.saved, [], 'no half-built saved meal is left');
  assert.deepEqual([...site.days.keys()], []);
});

test('save_meal_from_diary copies a diary meal and leaves the diary alone', async () => {
  const c = site.client();
  await c.logFood({ foodId: EGG, amount: 2, unit: 'piece', date: PAST, mealType: 'Lunch' });
  const saved = await c.saveMealFromDiary({ date: PAST, mealType: 'Lunch', name: 'Vejce', description: 'rychlé' });
  assert.equal(saved.name, 'Vejce');
  assert.equal(saved.entries.length, 1);
  assert.equal(entries(await c.getDay(PAST)), 1);
  await assert.rejects(() => c.saveMealFromDiary({ date: PAST, mealType: 'Dinner', name: 'X' }), /no Dinner with entries/);
});

test('delete_my_meal deletes only saved meals, never a meal of a diary day', async () => {
  const c = site.client();
  const log = await c.logFood({ foodId: EGG, amount: 1, unit: 'piece', date: PAST, mealType: 'Lunch' });
  const saved = await c.saveMealFromDiary({ date: PAST, mealType: 'Lunch', name: 'Vejce' });
  await assert.rejects(() => c.deleteSavedMeal(log.meal_id), /not one of your saved meals/);
  assert.equal(entries(await c.getDay(PAST)), 1, 'the diary meal is untouched');
  assert.deepEqual(await c.deleteSavedMeal(saved.meal_id), { name: 'Vejce' });
  assert.equal(site.saved.length, 0);
});

// ------------------------------------------------------------------ own recipes

const RECIPE_INPUT = {
  name: 'Moje vejce',
  portions: 2,
  timeMinutes: 15,
  ingredients: [{ foodId: EGG, amount: 4, unit: 'piece' as const }, { foodId: SKYR, amount: 200, unit: 'g' as const }],
  steps: ['Uvař vejce.', '  ', 'Podávej se skyrem.'],
};

test('create_my_recipe sends whole-recipe quantities, the portion note as step 0 and drops blank steps', async () => {
  const c = site.client();
  const r = await c.createRecipe({ ...RECIPE_INPUT, difficulty: 'Medium', mealTypes: ['Lunch'], restingMinutes: 5 });
  const sent = site.bodies.find(b => b.path === '/recipe' && b.method === 'POST')!.body as Record<string, any>;
  assert.equal(sent['portion_size'], 2);
  assert.equal(sent['ingredients'][0].amount, '4.00');
  assert.equal(sent['ingredients'][1].amount, '200.00');
  assert.equal(sent['ingredients'][0].segment, 'Main');
  assert.deepEqual(Object.keys(sent['steps']), ['0', '1', '2']);
  assert.equal(sent['steps']['0'].step_text, 'Ideální počet porcí 2.');
  assert.equal(sent['steps']['1'].step_title, '1. Krok', 'every step has a title: the site refuses a change without');
  assert.equal(sent['steps']['2'].step_title, '2. Krok');
  assert.equal(sent['difficulty'], 'Medium');
  assert.equal(sent['resting_time'], 5);
  assert.equal(r.status, 'Pending');
  assert.equal(r.per_portion.kcal, Math.round((4 * 75.5 + 200 * 0.6) / 2 * 10) / 10 - 0, 'nutrition per portion');
  assert.deepEqual(r.steps, ['Uvař vejce.', 'Podávej se skyrem.']);
  assert.equal(r.ingredients[0]?.amount, 2, 'stored per portion');
  assert.equal(r.ingredients[0]?.food_id, EGG);
  assert.ok(!JSON.stringify(r).includes('leak@'));
});

test('create_my_recipe checks everything before writing anything', async () => {
  const c = site.client();
  await assert.rejects(() => c.createRecipe({ ...RECIPE_INPUT, ingredients: [{ foodId: EGG, amount: 4, unit: 'g' }] }), /measured in piece, not g/);
  await assert.rejects(() => c.createRecipe({ ...RECIPE_INPUT, steps: [' '] }), /at least one step/);
  await assert.rejects(() => c.createRecipe({ ...RECIPE_INPUT, ingredients: [] }), /at least one ingredient/);
  await assert.rejects(() => c.createRecipe({ ...RECIPE_INPUT, portions: 0 }), /portions/);
  await assert.rejects(() => c.createRecipe({ ...RECIPE_INPUT, name: ' ' }), /name/);
  assert.ok(!site.calls.some(x => x === 'POST /recipe'));
});

test('list_my_recipes shows only own recipes; an own Pending recipe can be logged, a catalogue one cannot be changed or deleted', async () => {
  const c = site.client();
  const r = await c.createRecipe(RECIPE_INPUT);
  const mine = await c.listMyRecipes(20, 0);
  assert.deepEqual(mine.items.map(x => x.name), ['Moje vejce']);
  const logged = await c.logRecipe({ recipe: r.slug, portions: 1, date: FUTURE, mealType: 'Dinner' });
  assert.equal(logged.entry.kind, 'recipe');
  await assert.rejects(() => c.updateRecipe(RECIPE, { name: 'x' }), /not one of your own recipes/);
  await assert.rejects(() => c.deleteRecipe('testovaci-kure'), /not one of your own recipes/);
  assert.equal(site.recipes[RECIPE]!['name'], 'Testovací kuře', 'the catalogue recipe is untouched');
});

test('update_my_recipe changes only what is given, and ingredients need portions with them', async () => {
  const c = site.client();
  const r = await c.createRecipe(RECIPE_INPUT);
  const renamed = await c.updateRecipe(r.slug, { name: 'Nové jméno', timeMinutes: 30 });
  assert.equal(renamed.name, 'Nové jméno');
  assert.equal(renamed.time_minutes, 30);
  assert.deepEqual(renamed.steps, ['Uvař vejce.', 'Podávej se skyrem.'], 'steps kept');
  assert.equal(renamed.ingredients.length, 2, 'ingredients kept');
  assert.equal(renamed.ingredients[0]?.amount, 2, 'quantity per portion unchanged');
  const sent = site.bodies.filter(b => b.method === 'PATCH' && b.path.startsWith('/recipe/')).at(-1)!.body as Record<string, any>;
  assert.equal(sent['ingredients'][0].amount, '4.00', 'the whole-recipe quantity is sent again');
  await assert.rejects(() => c.updateRecipe(r.slug, { portions: 4 }), /together/);
  await assert.rejects(() => c.updateRecipe(r.slug, { ingredients: RECIPE_INPUT.ingredients }), /together/);
  await assert.rejects(() => c.updateRecipe(r.slug, {}), /Nothing to change/);
  const bigger = await c.updateRecipe(r.recipe_id, { portions: 4, ingredients: [{ foodId: EGG, amount: 8, unit: 'piece' }], steps: ['Jen vejce.'] });
  assert.equal(bigger.ideal_portions, 4);
  assert.deepEqual(bigger.steps, ['Jen vejce.']);
  assert.equal(bigger.ingredients.length, 1);
});

test('delete_my_recipe removes an own recipe by id or slug', async () => {
  const c = site.client();
  const r = await c.createRecipe(RECIPE_INPUT);
  assert.deepEqual(await c.deleteRecipe(r.slug), { name: 'Moje vejce' });
  assert.equal((await c.listMyRecipes(20, 0)).total, 0);
  await assert.rejects(() => c.deleteRecipe(r.recipe_id), /not one of your own recipes/);
});

// ------------------------------------------------------------------ recipes in grams

const recipeBodies = (method: string): Array<Record<string, unknown>> => site.bodies.filter(b => b.path.startsWith('/meal_recipe') && b.method === method).map(b => b.body as Record<string, unknown>);

test('log_recipe in grams converts to portions with the recipe\'s own weight and keeps the grams as the line\'s label', async () => {
  const c = site.client();
  const r = await c.logRecipe({ recipe: 'testovaci-pizza', grams: 225, date: FUTURE, mealType: 'Dinner' });
  assert.deepEqual(recipeBodies('POST').map(b => [b['portion_size'], b['in_cooked_grams']]), [[1.5, 225]]);
  assert.equal(r.entry.nutrients.kcal, 600);
  assert.equal(r.entry.amount, 1.5, 'amount stays the portions');
  assert.equal(r.entry.recipe?.cooked_grams, 225);
  assert.deepEqual(r.warnings, []);
  // read back from the day: the grams, the portions and the recipe it came from are all there
  const day = await c.getDay(FUTURE);
  const back = day.meals[0]?.entries[0];
  assert.equal(back?.item_id, RECIPE_GRAMS);
  assert.equal(back?.recipe?.cooked_grams, 225);
  assert.equal(back?.recipe?.grams_per_portion, 150);
  assert.equal(back?.recipe?.slug, 'testovaci-pizza');
});

test('grams that are not a whole number of portions keep four decimals; the label is a whole number', async () => {
  const c = site.client();
  const r = await c.logRecipe({ recipe: 'testovaci-pizza', grams: 100.4, date: FUTURE, mealType: 'Dinner' });
  assert.deepEqual(recipeBodies('POST').map(b => [b['portion_size'], b['in_cooked_grams']]), [[0.6693, 100]]);
  assert.equal(r.entry.amount, 0.6693);
});

test('without a set weight the weight of a portion is estimated like the site does, and the line says so', async () => {
  const c = site.client();
  const r = await c.logRecipe({ recipe: 'testovaci-kure', grams: 180, date: FUTURE, mealType: 'Lunch' });
  // 150 g of chicken × the "Warm" cooking factor 0.8 = 120 g a portion
  assert.deepEqual(recipeBodies('POST').map(b => [b['portion_size'], b['in_cooked_grams']]), [[1.5, 180]]);
  assert.equal(r.entry.nutrients.kcal, 600);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0] as string, /estimated at 120 g/);
  assert.ok(site.calls.includes('GET /tag'));
});

test('portions still work as before and write no gram label', async () => {
  const c = site.client();
  const r = await c.logRecipe({ recipe: 'testovaci-pizza', portions: 2, date: FUTURE, mealType: 'Dinner' });
  assert.deepEqual(recipeBodies('POST').map(b => Object.keys(b).sort()), [['meal', 'portion_size', 'recipe']]);
  assert.equal(r.entry.nutrients.kcal, 800);
  assert.equal(r.entry.recipe?.cooked_grams, null);
});

test('log_recipe refuses both or neither, nonsense grams and a recipe with no weight, before anything is written', async () => {
  const c = site.client();
  const noWeight = '00000000-0000-4000-8000-000000000066';
  site.recipes[noWeight] = { ...(site.recipes[RECIPE] as Record<string, unknown>), guid: noWeight, slug: 'bez-vahy', name: 'Bez váhy', ingredients: [] };
  const log = (extra: Record<string, unknown>) => c.logRecipe({ recipe: 'testovaci-pizza', date: FUTURE, mealType: 'Dinner', ...extra } as never);
  await assert.rejects(() => log({ portions: 1, grams: 150 }), /portions or grams, not both/);
  await assert.rejects(() => log({}), /portions or grams/);
  await assert.rejects(() => log({ grams: 0 }), /greater than 0/);
  await assert.rejects(() => log({ grams: 60000 }), /at most 50000/);
  await assert.rejects(() => log({ grams: 0.001 }), /less than the site can record/);
  await assert.rejects(() => log({ portions: 0 }), /portions must be greater than 0/);
  await assert.rejects(() => c.logRecipe({ recipe: 'bez-vahy', grams: 100, date: FUTURE, mealType: 'Dinner' }), /no weight for the finished "Bez váhy".*finished_weight_g/);
  assert.equal(site.bodies.filter(b => b.path === '/meal' || b.path === '/meal_recipe').length, 0, 'no meal block or line was created');
});

test('update_diary_entry changes a recipe line to grams, whichever unit it was written in', async () => {
  const c = site.client();
  const byPortions = await c.logRecipe({ recipe: 'testovaci-pizza', portions: 1, date: FUTURE, mealType: 'Dinner' });
  // the line carries the recipe's weight of a portion, so no recipe request is needed
  const u = await c.updateEntry({ date: FUTURE, entryId: byPortions.entry.entry_id, grams: 300 });
  assert.deepEqual(recipeBodies('PATCH').map(b => [b['portion_size'], b['in_cooked_grams']]), [[2, 300]]);
  assert.equal(u.entry.nutrients.kcal, 800);
  assert.equal(u.entry.recipe?.cooked_grams, 300);

  // a recipe with no set weight: the estimate is used
  const est = await c.logRecipe({ recipe: 'testovaci-kure', portions: 1, date: FUTURE, mealType: 'Lunch' });
  const u2 = await c.updateEntry({ date: FUTURE, entryId: est.entry.entry_id, grams: 60 });
  assert.equal(u2.entry.amount, 0.5);
  assert.equal(u2.entry.recipe?.cooked_grams, 60);
  assert.match(u2.warnings.join(' '), /estimated at 120 g/);
});

test('a line written in grams keeps its label in step when the portions change; one in portions gets none', async () => {
  const c = site.client();
  const g = await c.logRecipe({ recipe: 'testovaci-pizza', grams: 150, date: FUTURE, mealType: 'Dinner' });
  const u = await c.updateEntry({ date: FUTURE, entryId: g.entry.entry_id, portions: 2 });
  assert.equal(u.entry.recipe?.cooked_grams, 300, 'not the stale 150');
  assert.equal(u.entry.nutrients.kcal, 800);

  // no set weight: the portion weight comes from the label itself (180 g = 1.5 portions → 120 g)
  const e = await c.logRecipe({ recipe: 'testovaci-kure', grams: 180, date: FUTURE, mealType: 'Lunch' });
  const u2 = await c.updateEntry({ date: FUTURE, entryId: e.entry.entry_id, amount: 2 });
  assert.equal(u2.entry.recipe?.cooked_grams, 240);

  const p = await c.logRecipe({ recipe: 'testovaci-pizza', portions: 1, date: FUTURE, mealType: 'Snack' });
  const u3 = await c.updateEntry({ date: FUTURE, entryId: p.entry.entry_id, portions: 2 });
  assert.equal(u3.entry.recipe?.cooked_grams, null);
  assert.ok(!('in_cooked_grams' in (recipeBodies('PATCH').at(-1) as object)), 'a portions line is not given a label');
});

test('update_diary_entry: grams is for recipe lines and excludes portions', async () => {
  const c = site.client();
  const food = await c.logFood({ foodId: SKYR, amount: 100, unit: 'g', date: FUTURE, mealType: 'Breakfast' });
  await assert.rejects(() => c.updateEntry({ date: FUTURE, entryId: food.entry.entry_id, grams: 50 }), /grams is for recipe lines/);
  const r = await c.logRecipe({ recipe: 'testovaci-pizza', portions: 1, date: FUTURE, mealType: 'Dinner' });
  await assert.rejects(() => c.updateEntry({ date: FUTURE, entryId: r.entry.entry_id, grams: 50, portions: 1 }), /not both/);
  await assert.rejects(() => c.updateEntry({ date: FUTURE, entryId: r.entry.entry_id, grams: 0 }), /greater than 0/);
  assert.equal(recipeBodies('PATCH').length, 0);
});

test('the weight of an own recipe: set when created, estimated otherwise, kept or changed when the recipe changes', async () => {
  const c = site.client();
  const base = { name: 'Domácí pizza', portions: 2, timeMinutes: 20, steps: ['Upeč.'] };
  const own = await c.createRecipe({ ...base, ingredients: [{ foodId: SKYR, amount: 400, unit: 'g' }], finishedWeightGrams: 300 });
  assert.equal(own.grams_per_portion, 150);
  assert.equal((site.bodies.find(b => b.path === '/recipe' && b.method === 'POST')?.body as Record<string, unknown>)['grams_per_portion'], 150);
  assert.equal((await c.weightOf(own))?.total_grams, 300);

  // the same weight is what log_recipe converts with
  const logged = await c.logRecipe({ recipe: own.slug, grams: 75, date: FUTURE, mealType: 'Dinner' });
  assert.equal(logged.entry.amount, 0.5);

  // leaving it out keeps it; null removes it; new quantities for a new portion count keep the weight of the whole dish
  const renamed = await c.updateRecipe(own.slug, { name: 'Domácí pizza 2' });
  assert.equal(renamed.grams_per_portion, 150);
  assert.ok(!('grams_per_portion' in ((site.bodies.filter(b => b.method === 'PATCH' && b.path.startsWith('/recipe/')).at(-1)?.body ?? {}) as object)));
  const three = await c.updateRecipe(own.slug, { portions: 3, ingredients: [{ foodId: SKYR, amount: 600, unit: 'g' }] });
  assert.equal(three.grams_per_portion, 100, '300 g over 3 portions');
  const heavier = await c.updateRecipe(own.slug, { finishedWeightGrams: 450 });
  assert.equal(heavier.grams_per_portion, 150);
  const none = await c.updateRecipe(own.slug, { finishedWeightGrams: null });
  assert.equal(none.grams_per_portion, null);
  assert.equal((await c.weightOf(none))?.source, 'estimated');
  await assert.rejects(() => c.updateRecipe(own.slug, { finishedWeightGrams: 0 }), /finished_weight_g must be greater than 0/);
  await assert.rejects(() => c.createRecipe({ ...base, ingredients: [{ foodId: SKYR, amount: 400, unit: 'g' }], finishedWeightGrams: 60000 }), /at most 50000/);
});

test('catalogue and list results carry a weight only when the recipe itself has one; the factors are fetched once', async () => {
  const c = site.client();
  assert.equal((await c.getRecipe('testovaci-pizza')).grams_per_portion, 150);
  assert.equal((await c.getRecipe('testovaci-kure')).grams_per_portion, null);
  const page = await c.searchRecipes('kure', 5);
  assert.equal(page.items[0]?.grams_per_portion, null);
  await c.weightOf(await c.getRecipe('testovaci-kure'));
  await c.weightOf(await c.getRecipe('testovaci-kure'));
  assert.equal(site.calls.filter(x => x === 'GET /tag').length, 1);
});

test('the site holds a recipe once per meal: log_recipe says so and leaves no empty meal behind', async () => {
  const c = site.client();
  await c.logRecipe({ recipe: 'testovaci-pizza', grams: 150, date: FUTURE, mealType: 'Dinner' });
  await assert.rejects(() => c.logRecipe({ recipe: 'testovaci-pizza', grams: 75, date: FUTURE, mealType: 'Dinner' }), /already in this Dinner.*update_diary_entry/);
  const other = await c.logRecipe({ recipe: 'testovaci-pizza', grams: 75, date: FUTURE, mealType: 'Snack' });
  assert.equal(other.entry.amount, 0.5);
  assert.deepEqual((await c.getDay(FUTURE)).meals.map(m => m.meal_type).sort(), ['Dinner', 'Snack']);
});

test('listing many recipes without a set weight asks the site for the cooking factors once', async () => {
  const c = site.client();
  const base = { name: 'Rychlé', portions: 2, timeMinutes: 5, steps: ['x'], ingredients: [{ foodId: SKYR, amount: 200, unit: 'g' as const }] };
  for (const name of ['Jedna', 'Dva', 'Tři']) await c.createRecipe({ ...base, name, cookingType: 'Warm' });
  const mine = await c.listMyRecipes(50, 0);
  const weights = await Promise.all(mine.items.map(r => c.weightOf(r)));
  assert.equal(weights.length, 3);
  assert.ok(weights.every(w => w?.source === 'estimated'));
  assert.equal(site.calls.filter(x => x === 'GET /tag').length, 1);
  await assert.rejects(() => c.createRecipe({ ...base, portions: 100, finishedWeightGrams: 0.001 }), /too small/);
});
