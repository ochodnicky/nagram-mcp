/**
 * The MCP-facing side: tool registry, annotations, input validation and output
 * shapes, with the real client running against the in-memory fake site.
 */

import { strict as assert } from 'node:assert';
import { afterEach, beforeEach, test } from 'node:test';
import type { McpServer } from '@modelcontextprotocol/server';
import { todayPrague, shiftDate } from '../nagram/client.js';
import { BEER, EGG, FakeSite, RECIPE, SKYR, CHEESE } from '../nagram/testkit.js';
import { loggableArgs, registerTools } from './tools.js';

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; structuredContent?: Record<string, any>; isError?: boolean }>;
interface Registered {
  config: { annotations?: Record<string, unknown>; description?: string; inputSchema?: { safeParse: (v: unknown) => { success: boolean } } };
  handler: Handler;
}

let site: FakeSite;
let tools: Map<string, Registered>;
beforeEach(() => {
  site = new FakeSite();
  site.install();
  tools = new Map();
  const server = {
    registerTool: (name: string, config: Registered['config'], handler: Handler) => {
      tools.set(name, { config, handler });
    },
  } as unknown as McpServer;
  registerTools(server, site.client());
});
afterEach(() => site.restore());

const FUTURE = shiftDate(todayPrague(), 5);
const call = (name: string, args: Record<string, unknown> = {}) => tools.get(name)!.handler(args);
const ok = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await call(name, args);
  assert.equal(r.isError, undefined, `${name}: ${r.content[0]?.text}`);
  return r.structuredContent!;
};

const EXPECTED = [
  'search_food', 'get_food', 'find_food_by_barcode', 'list_my_foods', 'set_favorite_food', 'create_own_food',
  'log_food', 'log_custom_food', 'log_recipe', 'list_my_meals', 'log_my_meal', 'create_my_meal', 'save_meal_from_diary', 'delete_my_meal',
  'get_day', 'get_diary_range', 'get_nutrient_ranking', 'get_stats_range', 'get_body_history', 'export_diary_csv',
  'update_diary_entry', 'delete_diary_entry', 'copy_meal', 'copy_day', 'delete_day', 'set_day_note',
  'log_water', 'delete_water_log', 'set_water_goal', 'log_body_measurements', 'get_goals', 'update_goals',
  'search_recipes', 'get_recipe', 'list_favorite_recipes', 'set_favorite_recipe',
  'list_my_recipes', 'create_my_recipe', 'update_my_recipe', 'delete_my_recipe',
  'list_recipe_filters', 'save_recipe_filter', 'delete_recipe_filter', 'list_modified_recipes', 'reorder_my_meals',
];

test('every tool is registered, with an input schema and a description', () => {
  assert.deepEqual([...tools.keys()].sort(), [...EXPECTED].sort());
  for (const [name, t] of tools) {
    assert.ok(t.config.inputSchema, `${name} has an input schema`);
    assert.ok((t.config.description ?? '').length > 40, `${name} has a real description`);
  }
});

test('annotations: reads are read-only, deleting and replacing tools are destructive, adding ones are not', () => {
  const READS = ['search_food', 'get_food', 'find_food_by_barcode', 'list_my_foods', 'list_my_meals', 'get_day', 'get_diary_range', 'get_nutrient_ranking', 'get_stats_range', 'get_body_history', 'export_diary_csv', 'get_goals', 'search_recipes', 'get_recipe', 'list_favorite_recipes', 'list_my_recipes', 'list_recipe_filters', 'list_modified_recipes'];
  const DESTRUCTIVE = ['update_diary_entry', 'delete_diary_entry', 'copy_meal', 'copy_day', 'delete_day', 'set_day_note', 'delete_water_log', 'set_water_goal', 'log_body_measurements', 'update_goals', 'delete_my_meal', 'update_my_recipe', 'delete_my_recipe', 'save_recipe_filter', 'delete_recipe_filter', 'reorder_my_meals'];
  const ADDING = ['log_food', 'log_custom_food', 'log_recipe', 'log_my_meal', 'create_my_meal', 'save_meal_from_diary', 'create_my_recipe', 'log_water', 'create_own_food', 'set_favorite_food', 'set_favorite_recipe'];
  for (const name of READS) {
    assert.equal(tools.get(name)?.config.annotations?.['readOnlyHint'], true, name);
    assert.equal(tools.get(name)?.config.annotations?.['destructiveHint'], false, name);
  }
  for (const name of DESTRUCTIVE) {
    assert.equal(tools.get(name)?.config.annotations?.['readOnlyHint'], false, name);
    assert.equal(tools.get(name)?.config.annotations?.['destructiveHint'], true, name);
  }
  for (const name of ADDING) {
    assert.equal(tools.get(name)?.config.annotations?.['readOnlyHint'], false, name);
    assert.equal(tools.get(name)?.config.annotations?.['destructiveHint'], false, name);
  }
  assert.equal(new Set([...READS, ...DESTRUCTIVE, ...ADDING]).size, EXPECTED.length, 'every tool is classified');
  for (const name of ['copy_day', 'copy_meal', 'log_food']) assert.equal(tools.get(name)?.config.annotations?.['idempotentHint'], false, name);
  assert.equal(tools.get('set_favorite_food')?.config.annotations?.['idempotentHint'], true);
});

test('input schemas reject the date and enum shapes the model most often gets wrong', () => {
  const schema = (name: string) => tools.get(name)!.config.inputSchema!;
  assert.equal(schema('get_day').safeParse({ date: '07.12.2026' }).success, false);
  assert.equal(schema('get_day').safeParse({ date: '2026-12-07' }).success, true);
  assert.equal(schema('log_food').safeParse({ food_id: 'x', meal_type: 'Brunch', amount: 1, unit: 'piece' }).success, false);
  assert.equal(schema('log_food').safeParse({ food_id: 'x', meal_type: 'Lunch', amount: 1, unit: 'pcs' }).success, false);
  assert.equal(schema('log_food').safeParse({ food_id: 'x', meal_type: 'Lunch', amount: 0, unit: 'g' }).success, false);
  assert.equal(schema('get_nutrient_ranking').safeParse({ from: '2026-11-01', nutrient: 'vitamin_c' }).success, false);
  assert.equal(schema('set_water_goal').safeParse({ ml: 100 }).success, false);
});

test('search_food reports unit, basis and the nutrition of the default portion', async () => {
  const out = await ok('search_food', { query: 'skyr' });
  const hit = out['results'][0];
  assert.equal(hit.unit, 'g');
  assert.deepEqual(hit.nutrition_per, { amount: 100, unit: 'g' });
  assert.equal(hit.default_portion.amount, 140);
  assert.equal(hit.default_portion.nutrition.kcal, 84);
  assert.equal(hit.nutrition.fiber, null);
  assert.equal(hit.sub_food_category, undefined, 'internal fields stay out');
  const none = await ok('search_food', { query: 'nonexistent' });
  assert.deepEqual(none['results'], []);
  assert.match(none['hint'], /create_own_food/);
});

test('log_food then get_day: totals, remaining against goals, water for drinks, and a reading guide', async () => {
  const logged = await ok('log_food', { food_id: EGG, meal_type: 'Breakfast', amount: 2, unit: 'piece', date: FUTURE });
  assert.equal(logged['logged'].nutrients.kcal, 151);
  assert.equal(logged['created_meal'], true);
  await ok('log_food', { food_id: BEER, meal_type: 'Dinner', amount: 500, unit: 'ml', date: FUTURE });
  const day = await ok('get_day', { date: FUTURE });
  assert.equal(day['entry_count'], 2);
  assert.equal(day['totals'].kcal, 151 + 210);
  assert.equal(day['progress'].kcal.remaining, 2000 - 361);
  assert.equal(day['water'].drunk_ml, 500);
  assert.equal(day['water'].goal_ml, 2000);
  assert.equal(day['meals'][0].label, 'Snídaně');
  assert.equal(day['meals'][0].entries[0].entry_id, logged['logged'].entry_id);
  assert.match(day['reading_guide'], /null = the site does not know/);
  assert.deepEqual(day['incomplete_nutrients'], undefined);
});

test('an empty day still reports goals (the account defaults) so "what is left today" works', async () => {
  const out = await ok('get_day', { date: FUTURE });
  assert.equal(out['entry_count'], 0);
  assert.equal(out['goals_source'], 'default');
  assert.equal(out['progress'].kcal.remaining, 2000);
  assert.equal(out['water'].goal_ml, 2000);
});

test('search_food lists servings and log_food takes one with a count', async () => {
  const found = await ok('search_food', { query: 'eidam' });
  assert.deepEqual(found.results[0].servings[0], { serving: 'slice', name: 'Plátek', amount: 20, unit: 'g', estimate: true });
  const logged = await ok('log_food', { food_id: CHEESE, meal_type: 'Lunch', serving: 'portion', count: 2, date: FUTURE });
  assert.equal(logged.logged.amount, 80);
  assert.equal(logged.logged.unit, 'g');
});

test('a wrong unit comes back as an in-band tool error that says what to do', async () => {
  const r = await call('log_food', { food_id: EGG, meal_type: 'Lunch', amount: 100, unit: 'g', date: FUTURE });
  assert.equal(r.isError, true);
  assert.match(r.content[0]!.text, /measured in piece, not g/);
});

test('log_custom_food creates the own food and logs it; a dish defaults to amount 1 piece', async () => {
  const out = await ok('log_custom_food', { name: 'Svíčková v restauraci', unit: 'piece', kcal: 850, protein: 40, carbohydrates: 90, fat: 35, meal_type: 'Lunch', date: FUTURE });
  assert.equal(out['logged'].amount, 1);
  assert.equal(out['logged'].unit, 'piece');
  assert.equal(out['reused_existing_food'], false);
  const r = await call('log_custom_food', { name: 'Těstoviny', unit: 'g', kcal: 150, protein: 5, carbohydrates: 30, fat: 1, meal_type: 'Lunch' });
  assert.equal(r.isError, true, 'a weight-based food needs an amount');
  assert.match(r.content[0]!.text, /how much was eaten/);
});

test('copy_day refuses to overwrite without replace and says why', async () => {
  const past = '2026-11-10';
  const other = '2026-11-11';
  await ok('log_food', { food_id: EGG, meal_type: 'Lunch', amount: 1, unit: 'piece', date: past });
  await ok('log_food', { food_id: SKYR, meal_type: 'Lunch', amount: 100, unit: 'g', date: other });
  const refused = await call('copy_day', { date: past, to_date: other });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]!.text, /REPLACES the target day/);
  const done = await ok('copy_day', { date: past, to_date: other, replace: true });
  assert.equal(done['replaced_entries'], 1);
});

test('get_diary_range: filled, empty, and the brief form', async () => {
  await ok('log_food', { food_id: EGG, meal_type: 'Lunch', amount: 2, unit: 'piece', date: '2026-11-10' });
  const out = await ok('get_diary_range', { from: '2026-11-09', to: '2026-11-11', detail: 'brief' });
  assert.deepEqual(out['days'].map((d: any) => d.status), ['empty', 'filled', 'empty']);
  assert.match(out['days'][1].meals[0].entries[0], /Testovací vejce 2 piece/);
  assert.equal(out['days'][1].progress, undefined, 'brief carries no per-nutrient progress');
  assert.equal(out['days'][1].totals.kcal, 151);
});

test('get_nutrient_ranking and export_diary_csv read the same days', async () => {
  await ok('log_food', { food_id: SKYR, meal_type: 'Lunch', amount: 200, unit: 'g', date: '2026-11-10' });
  const r = await ok('get_nutrient_ranking', { from: '2026-11-09', to: '2026-11-11', nutrient: 'protein' });
  assert.equal(r['ranking'][0].name, 'Testovací skyr');
  assert.equal(r['ranking'][0].total, 22);
  const csv = await ok('export_diary_csv', { from: '2026-11-09', to: '2026-11-11' });
  assert.equal(csv['rows'], 1);
  assert.match(csv['csv'], /Testovací skyr,200,g,120/);
});

test('log_recipe and get_recipe', async () => {
  const out = await ok('log_recipe', { recipe: 'testovaci-kure', portions: 2, meal_type: 'Lunch', date: FUTURE });
  assert.equal(out['logged'].nutrients.kcal, 800);
  const r = await ok('get_recipe', { recipe: RECIPE });
  assert.equal(r['nutrition_per_portion'].kcal, 400);
  assert.deepEqual(r['steps'], ['Uvař.', 'Podávej.']);
});

test('get_goals reads the day and the profile without personal fields; update_goals shows before and after', async () => {
  const goals = await ok('get_goals', { date: FUTURE });
  assert.equal(goals['goals_for_day'].kcal, 2000);
  assert.equal(goals['goal'], 'reduce');
  assert.ok(!/leak@|1990|Testovací 1/.test(JSON.stringify(goals)));
  const up = await ok('update_goals', { date: FUTURE, protein: 170 });
  assert.equal(up['before'].protein, 150);
  assert.equal(up['after'].protein, 170);
});

test('favourites never echo the user record the site sends back', async () => {
  const out = await ok('set_favorite_recipe', { recipe_id: RECIPE, favorite: true });
  assert.deepEqual(out, { ok: true, recipe_id: RECIPE, favorite: true });
  assert.ok(!JSON.stringify(out).includes('leak@'));
});

test('get_stats_range and get_body_history', async () => {
  const stats = await ok('get_stats_range', { days: 14, to: '2026-11-11' });
  assert.equal(stats['summary'].days_averaged, 2);
  assert.equal(stats['days'][0].kcal, 2000);
  await ok('log_body_measurements', { date: '2026-11-10', weight: 82.4 });
  await ok('log_body_measurements', { date: '2026-11-11', weight: 82.0 });
  const history = await ok('get_body_history', { from: '2026-11-01', to: '2026-11-30' });
  assert.equal(history['weight_change_kg'], -0.4);
});

test('loggableArgs never lets the SDK request context (access token) near a log line', () => {
  assert.deepEqual(loggableArgs({ mcpReq: { signal: {} }, http: { headers: { authorization: 'Bearer secret' } } }), {});
  assert.deepEqual(loggableArgs({ date: '2026-11-10' }), { date: '2026-11-10' });
});

test('create_my_meal, list_my_meals, log_my_meal and delete_my_meal work together', async () => {
  const created = await ok('create_my_meal', { name: 'Moje vajíčka', meal_type: 'Breakfast', items: [{ food_id: EGG, amount: 3, unit: 'piece' }], description: 'Uvař.' });
  const id = created['created'].meal_id;
  assert.equal(created['created'].totals.kcal, 226.5);
  assert.deepEqual(created['created'].entries, ['Testovací vejce 3 piece']);
  const list = await ok('list_my_meals');
  assert.equal(list['results'][0].name, 'Moje vajíčka');
  const logged = await ok('log_my_meal', { meal_id: id, meal_type: 'Lunch', date: FUTURE });
  assert.equal(logged['logged'].length, 1);
  assert.equal((await ok('get_day', { date: FUTURE }))['entry_count'], 1);
  await ok('delete_my_meal', { meal_id: id });
  assert.equal((await ok('list_my_meals'))['total'], 0);
  assert.equal((await ok('get_day', { date: FUTURE }))['entry_count'], 1, 'lines already logged stay');
  const bad = await call('delete_my_meal', { meal_id: id });
  assert.equal(bad.isError, true);
});

test('create_my_meal refuses an empty or oversized list at the schema', () => {
  const schema = tools.get('create_my_meal')!.config.inputSchema!;
  assert.equal(schema.safeParse({ name: 'X', meal_type: 'Lunch', items: [] }).success, false);
  assert.equal(schema.safeParse({ name: 'X', meal_type: 'Lunch', items: [{ food_id: 'a', amount: 1, unit: 'g' }] }).success, true);
});

test('own recipes end to end through the tools: create, list, log, update, delete', async () => {
  const created = await ok('create_my_recipe', {
    name: 'Moje vejce', portions: 2, time_minutes: 15,
    ingredients: [{ food_id: EGG, amount: 4, unit: 'piece' }], steps: ['Uvař.', 'Podávej.'], difficulty: 'Easy', meal_types: ['Lunch'],
  });
  const slug = created['created'].slug;
  assert.equal(created['created'].status, 'Pending');
  assert.equal(created['created'].nutrition_per_portion.kcal, 151);
  assert.deepEqual(created['created'].steps, ['Uvař.', 'Podávej.']);
  assert.equal(created['created'].ingredients[0].amount_per_portion, 2);
  assert.equal((await ok('list_my_recipes'))['total'], 1);
  const logged = await ok('log_recipe', { recipe: slug, portions: 1, meal_type: 'Lunch', date: FUTURE });
  assert.equal(logged['logged'].nutrients.kcal, 151);
  const updated = await ok('update_my_recipe', { recipe: slug, name: 'Přejmenované', time_minutes: 25 });
  assert.equal(updated['updated'].name, 'Přejmenované');
  const bad = await call('update_my_recipe', { recipe: slug, portions: 3 });
  assert.equal(bad.isError, true);
  await ok('delete_my_recipe', { recipe: slug });
  assert.equal((await ok('list_my_recipes'))['total'], 0);
  assert.equal((await ok('get_day', { date: FUTURE }))['entry_count'], 1, 'logged lines stay');
});

test('search_recipes sends the site\'s filters, and needs a name or a filter', async () => {
  const res = await ok('search_recipes', { meal_types: ['Dinner'], kcal_max: 500, time_max: 30, order_by: 'protein', order_direction: 'desc', diet: 'Gluten free', dietary_preference: 'Vegan', exclude_ingredients: [EGG], offset: 10 });
  assert.equal(res['results'].length, 1);
  const q = new URLSearchParams(site.calls.filter(c => c.startsWith('GET /recipe?')).at(-1)!.split('?')[1]);
  assert.equal(q.get('meal_types'), 'Dinner');
  assert.equal(q.get('calories__lte'), '500');
  assert.equal(q.get('time_minutes__lte'), '30');
  assert.equal(q.get('order'), '-protein_in_total');
  assert.equal(q.get('diet_types'), 'Gluten free');
  assert.equal(q.get('dietary_preference'), 'Vegan');
  assert.equal(q.get('exclude_ingredients'), EGG);
  assert.equal(q.get('offset'), '10');
  assert.equal(q.get('status'), 'Approved');
  assert.equal(q.get('search'), null);
  assert.equal(q.get('calories__gte'), null, 'what is not asked for is not sent');
  assert.equal((await call('search_recipes', {})).isError, true, 'no query and no filter');
  assert.equal((await call('search_recipes', { kcal_max: 500, kcal_min: 600 })).isError, true);
  assert.equal((await call('search_recipes', { must_ingredients: ['egg'] })).isError, true, 'foods are ids');
  await ok('search_recipes', { query: 'Zapečené', order_by: 'newest' });
  assert.equal(new URLSearchParams(site.calls.filter(c => c.startsWith('GET /recipe?')).at(-1)!.split('?')[1]).get('order'), '-created_at', 'newest first by default');
  assert.equal(tools.get('search_recipes')!.config.inputSchema!.safeParse({ difficulty: ['Hard'] }).success, false);
});

test('saved recipe filters: save, list, search with one, replace, delete', async () => {
  assert.deepEqual((await ok('list_recipe_filters'))['filters'], []);
  const saved = (await ok('save_recipe_filter', { name: 'Rychlá večeře', meal_types: ['Dinner'], time_max: 30, kcal_max: 600, order_by: 'protein', order_direction: 'desc' }))['saved'];
  assert.deepEqual(saved.criteria, { diet: 'Without restrictions', dietary_preference: 'All', dietary_goal: 'Weight maintain', meal_types: ['Dinner'], time_max: 30, kcal_max: 600, order_by: 'protein', order_direction: 'desc' });
  const sent = site.bodies.find(b => b.path === '/user_filter')!.body as Record<string, any>;
  assert.deepEqual(sent['time_minutes'], [10, 30], 'the site stores the form state: a slider range');
  assert.deepEqual(sent['calorie_span'], [50, 600]);
  assert.equal(sent['orderingVar'], 'protein_in_total');
  assert.equal(sent['orderingDirection'], '-');
  assert.equal(sent['cooking_type'].length, 2);
  assert.equal(typeof sent['user'], 'string', 'the filter is tied to the account');
  assert.equal((await ok('list_recipe_filters'))['filters'].length, 1);
  await ok('search_recipes', { saved_filter: 'rychlá VEČEŘE', kcal_max: 450 });
  const q = new URLSearchParams(site.calls.filter(c => c.startsWith('GET /recipe?')).at(-1)!.split('?')[1]);
  assert.equal(q.get('time_minutes__lte'), '30');
  assert.equal(q.get('calories__lte'), '450', 'what is given beats the saved filter');
  assert.equal(q.get('order'), '-protein_in_total');
  assert.equal((await call('save_recipe_filter', { name: 'RYCHLÁ večeře', time_max: 20 })).isError, true, 'same name twice');
  assert.equal((await call('save_recipe_filter', { name: 'Moc', time_max: 500 })).isError, true, 'outside the sliders');
  assert.equal((await call('save_recipe_filter', { name: 'Žádná', dietary_preference: 'Vegan' })).isError, undefined);
  const replaced = (await ok('save_recipe_filter', { filter_id: saved.filter_id, name: 'Rychlá večeře 2', dietary_preference: 'Vegetarian' }))['saved'];
  assert.equal(replaced.name, 'Rychlá večeře 2');
  assert.equal(replaced.criteria.dietary_preference, 'Vegetarian');
  assert.equal(replaced.criteria.time_max, undefined, 'a replace is a replace');
  assert.equal((await call('save_recipe_filter', { filter_id: 'nope', name: 'x' })).isError, true);
  assert.equal((await ok('delete_recipe_filter', { filter: 'rychlá večeře 2' }))['deleted'].filter_id, saved.filter_id);
  assert.equal((await ok('list_recipe_filters'))['filters'].length, 1);
  assert.equal((await call('delete_recipe_filter', { filter: 'rychlá večeře 2' })).isError, true);
});

test('saved filters: rename keeps the criteria, a replace needs some, names must be unambiguous, and an inherited direction is not kept', async () => {
  const saved = (await ok('save_recipe_filter', { name: 'Bílkoviny', meal_types: ['Lunch'], kcal_max: 700, order_by: 'protein', order_direction: 'desc' }))['saved'];
  const renamed = (await ok('save_recipe_filter', { filter_id: saved.filter_id, name: 'Bílkoviny 2' }))['saved'];
  assert.equal(renamed.name, 'Bílkoviny 2');
  assert.deepEqual(renamed.criteria, saved.criteria, 'a rename is only a rename');
  assert.equal((await call('save_recipe_filter', { filter_id: saved.filter_id })).isError, undefined, 'no name and no criteria: nothing to do, but nothing lost');
  assert.deepEqual((await ok('list_recipe_filters'))['filters'][0].criteria, saved.criteria);
  await ok('search_recipes', { saved_filter: 'Bílkoviny 2', order_by: 'time' });
  assert.equal(new URLSearchParams(site.calls.filter(c => c.startsWith('GET /recipe?')).at(-1)!.split('?')[1]).get('order'), 'time_minutes', 'quickest first, not slowest');
  site.userFilters.push({ ...site.userFilters[0], id: 9, guid: '22222222-2222-4222-8222-222222222222' });
  assert.equal((await call('delete_recipe_filter', { filter: 'Bílkoviny 2' })).isError, true, 'two filters of one name');
  assert.equal((await ok('delete_recipe_filter', { filter: '22222222-2222-4222-8222-222222222222' }))['deleted'].filter_id, '22222222-2222-4222-8222-222222222222');
  assert.equal((await call('search_recipes', { order_direction: 'desc' })).isError, true, 'a direction alone is no filter');
  assert.equal((await call('save_recipe_filter', { name: 'X', time_max: 5 })).isError, true);
  assert.equal((await call('save_recipe_filter', { name: 'X', kcal_min: 900 })).isError, true);
  const text = JSON.stringify([await ok('list_recipe_filters'), saved]);
  assert.ok(!/leak@example|Testovací 1|1990-01-01/.test(text), 'nothing of the profile leaks');
});

test('a saved filter the site\'s own form made keeps its foods when it is changed', async () => {
  site.userFilters.push({ id: 1, guid: '11111111-1111-4111-8111-111111111111', name: 'S vejci', diet_types: 'Without restrictions', dietary_preference: 'All', dietary_goal: 'Weight maintain', meal_types: [], cooking_type: ['Warm', 'Cold'], difficulty: ['Easy', 'Medium', 'Difficult'], time_minutes: [10, 120], calorie_span: [50, 850], orderingVar: 'created_at', orderingDirection: '+', must_ingredients: [{ guid: EGG, name: 'Vejce' }], pantry_ingredients: [], exclude_ingredients: [], status: 'Approved', user: 'x' });
  const listed = (await ok('list_recipe_filters'))['filters'][0];
  assert.deepEqual(listed.criteria.must_ingredients, [EGG]);
  assert.equal(listed.criteria.order_by, 'newest');
  assert.equal(listed.criteria.order_direction, 'desc', 'the form shows "newest" the other way round');
  await ok('save_recipe_filter', { filter_id: listed.filter_id, difficulty: ['Easy'] });
  const patch = site.bodies.find(b => b.method === 'PATCH' && b.path.startsWith('/user_filter/'))!.body as Record<string, any>;
  assert.deepEqual(patch['must_ingredients'], [{ guid: EGG, name: 'Vejce' }]);
  assert.deepEqual(patch['difficulty'], ['Easy']);
  assert.equal((await call('save_recipe_filter', { name: 'Nový', must_ingredients: [EGG] })).isError, true, 'foods are not part of the saved criteria');
});

test('list_modified_recipes lists the saved modifications with their original', async () => {
  const res = await ok('list_modified_recipes');
  assert.equal(res['total'], 1);
  assert.equal(res['results'][0].name, 'Zapečenky Modifikace');
  assert.equal(res['results'][0].original_recipe_slug, 'zapecenky-b163d832');
  assert.equal(res['results'][0].nutrition_per_portion.kcal, 100);
});

test('reorder_my_meals puts the named saved meals first and refuses foreign ids', async () => {
  const ids: string[] = [];
  for (const name of ['A', 'B', 'C']) ids.push((await ok('create_my_meal', { name, meal_type: 'Lunch', items: [{ food_id: EGG, amount: 1, unit: 'piece' }] }))['created'].meal_id);
  assert.deepEqual((await ok('list_my_meals'))['results'].map((m: { name: string }) => m.name), ['C', 'B', 'A']);
  const res = await ok('reorder_my_meals', { meal_ids: [ids[0], ids[1]] });
  assert.deepEqual(res['order'].map((o: { name: string }) => o.name), ['A', 'B', 'C'], 'the ones left out follow');
  assert.deepEqual((await ok('list_my_meals'))['results'].map((m: { name: string }) => m.name), ['A', 'B', 'C']);
  assert.equal((await call('reorder_my_meals', { meal_ids: [ids[0], '00000000-0000-4000-8000-000000000000'] })).isError, true, 'the site would ignore it silently');
  assert.equal((await call('reorder_my_meals', { meal_ids: [ids[0], ids[0]] })).isError, true);
  assert.equal((await call('reorder_my_meals', { meal_ids: ['nope'] })).isError, true);
  assert.deepEqual((await ok('list_my_meals'))['results'].map((m: { name: string }) => m.name), ['A', 'B', 'C'], 'a refused call changes nothing');
});

test('recipe input schemas reject what the site would refuse', () => {
  const schema = tools.get('create_my_recipe')!.config.inputSchema!;
  const ok1 = { name: 'X', portions: 2, time_minutes: 10, ingredients: [{ food_id: 'a', amount: 1, unit: 'g' }], steps: ['a'] };
  assert.equal(schema.safeParse(ok1).success, true);
  assert.equal(schema.safeParse({ ...ok1, difficulty: 'Hard' }).success, false);
  assert.equal(schema.safeParse({ ...ok1, portions: 1.5 }).success, false);
  assert.equal(schema.safeParse({ ...ok1, steps: [] }).success, false);
  assert.equal(schema.safeParse({ ...ok1, ingredients: [{ food_id: 'a', amount: 1 }] }).success, false);
  assert.equal(schema.safeParse({ ...ok1, ingredients: [{ food_id: 'a', serving: 'slice', count: 2 }] }).success, true);
  assert.equal(schema.safeParse({ ...ok1, ingredients: [{ food_id: 'a', serving: 'portion', portions: 3 }] }).success, false, 'portions is not silently dropped');
});

// ------------------------------------------------------------------ recipes in grams

test('log_recipe in grams answers in both units, and get_day / get_diary_range show how the line was written', async () => {
  const out = await ok('log_recipe', { recipe: 'testovaci-pizza', grams: 225, meal_type: 'Dinner', date: FUTURE });
  const wire = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T; // what a client receives: no undefined keys
  assert.deepEqual(
    wire({ ...out['logged'], entry_id: undefined, nutrients: out['logged'].nutrients.kcal }),
    { kind: 'recipe', name: 'Testovací pizza', amount: 1.5, unit: 'portion', logged_in: 'grams', portions: 1.5, grams: 225, grams_per_portion: 150, nutrients: 600 },
  );
  assert.equal(out['warnings'], undefined);

  const portions = await ok('log_recipe', { recipe: 'testovaci-pizza', portions: 1, meal_type: 'Snack', date: FUTURE });
  assert.equal(portions['logged'].logged_in, 'portions');
  assert.equal(portions['logged'].grams, 150, 'a portions line shows what it weighs when the recipe says');

  const d = await ok('get_day', { date: FUTURE });
  const lines = d['meals'].flatMap((m: { entries: unknown[] }) => m.entries) as Array<Record<string, unknown>>;
  assert.deepEqual(lines.map(l => [l['logged_in'], l['portions'], l['grams']]).sort(), [['grams', 1.5, 225], ['portions', 1, 150]]);
  assert.ok(lines.every(l => l['unit'] === 'portion'), 'amount and unit stay as they were');

  const range = await ok('get_diary_range', { from: FUTURE, to: FUTURE });
  assert.equal(range['days'][0].meals.flatMap((m: { entries: unknown[] }) => m.entries).find((e: Record<string, unknown>) => e['logged_in'] === 'grams').grams, 225);
  const brief = await ok('get_diary_range', { from: FUTURE, to: FUTURE, detail: 'brief' });
  assert.deepEqual(brief['days'][0].meals.flatMap((m: { entries: string[] }) => m.entries).sort(), ['Testovací pizza 1 portion', 'Testovací pizza 225 g']);
});

test('log_recipe: portions or grams, never both, and a recipe without weight says what is missing', async () => {
  const both = await call('log_recipe', { recipe: 'testovaci-pizza', portions: 1, grams: 100, meal_type: 'Dinner', date: FUTURE });
  assert.equal(both.isError, true);
  assert.match(both.content[0]?.text ?? '', /not both/);
  const none = await call('log_recipe', { recipe: 'testovaci-pizza', meal_type: 'Dinner', date: FUTURE });
  assert.equal(none.isError, true);
  assert.equal(tools.get('log_recipe')!.config.inputSchema!.safeParse({ recipe: 'x', portions: 1, meal_type: 'Lunch' }).success, true, 'portions alone is still valid');
  assert.equal(tools.get('log_recipe')!.config.inputSchema!.safeParse({ recipe: 'x', grams: 200, meal_type: 'Lunch' }).success, true);
  assert.equal(tools.get('log_recipe')!.config.inputSchema!.safeParse({ recipe: 'x', grams: -1, meal_type: 'Lunch' }).success, false);
  assert.equal((await ok('get_day', { date: FUTURE }))['entry_count'], 0);
});

test('get_recipe and list_my_recipes give the weight of the dish and the nutrition per 100 g', async () => {
  const set = await ok('get_recipe', { recipe: 'testovaci-pizza' });
  assert.deepEqual(
    JSON.parse(JSON.stringify({ ...set['weight'], nutrition_per_100g: { kcal: set['weight'].nutrition_per_100g.kcal, protein: set['weight'].nutrition_per_100g.protein } })),
    { source: 'set on the recipe', grams_per_portion: 150, total_grams: 300, nutrition_per_100g: { kcal: 266.7, protein: 13.3 } },
  );
  const est = await ok('get_recipe', { recipe: 'testovaci-kure' });
  assert.equal(est['weight'].source, 'estimated from the ingredients');
  assert.equal(est['weight'].grams_per_portion, 120);
  assert.equal(est['weight'].nutrition_per_100g.kcal, 333.3);
  assert.match(est['weight'].notes[0], /estimated/);

  const created = await ok('create_my_recipe', { name: 'Domácí pizza', portions: 2, time_minutes: 20, ingredients: [{ food_id: SKYR, amount: 400, unit: 'g' }], steps: ['Upeč.'], finished_weight_g: 300 });
  assert.equal(created['created'].weight.source, 'set on the recipe');
  assert.equal(created['created'].weight.total_grams, 300);
  const plain = await ok('create_my_recipe', { name: 'Bez váhy', portions: 2, time_minutes: 20, ingredients: [{ food_id: SKYR, amount: 400, unit: 'g' }], steps: ['Upeč.'] });
  assert.equal(plain['created'].weight.source, 'estimated from the ingredients');

  const list = await ok('list_my_recipes', {});
  assert.deepEqual(list['results'].map((r: Record<string, any>) => [r['name'], r['weight'].source, r['weight'].grams_per_portion]), [['Bez váhy', 'estimated from the ingredients', 200], ['Domácí pizza', 'set on the recipe', 150]]);
  const fast = await ok('list_my_recipes', { include_weight: false });
  assert.deepEqual(fast['results'].map((r: Record<string, any>) => r['weight'] !== undefined), [false, true], 'only a weight the recipe itself carries');

  // and it is what the own recipe is logged with
  const logged = await ok('log_recipe', { recipe: created['created'].slug, grams: 150, meal_type: 'Dinner', date: FUTURE });
  assert.equal(logged['logged'].portions, 1);

  const cleared = await ok('update_my_recipe', { recipe: created['created'].slug, finished_weight_g: null });
  assert.equal(cleared['updated'].weight.source, 'estimated from the ingredients');
});

test('update_diary_entry changes a recipe line to grams', async () => {
  const logged = await ok('log_recipe', { recipe: 'testovaci-pizza', portions: 1, meal_type: 'Dinner', date: FUTURE });
  const out = await ok('update_diary_entry', { entry_id: logged['logged'].entry_id, date: FUTURE, grams: 75 });
  assert.equal(out['updated'].portions, 0.5);
  assert.equal(out['updated'].grams, 75);
  assert.equal(out['updated'].logged_in, 'grams');
  assert.equal(out['updated'].nutrients.kcal, 200);
});
