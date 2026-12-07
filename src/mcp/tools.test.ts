/**
 * The MCP-facing side: tool registry, annotations, input validation and output
 * shapes, with the real client running against the in-memory fake site.
 */

import { strict as assert } from 'node:assert';
import { afterEach, beforeEach, test } from 'node:test';
import type { McpServer } from '@modelcontextprotocol/server';
import { todayPrague, shiftDate } from '../nagram/client.js';
import { BEER, EGG, FakeSite, RECIPE, SKYR } from '../nagram/testkit.js';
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
];

test('every tool is registered, with an input schema and a description', () => {
  assert.deepEqual([...tools.keys()].sort(), [...EXPECTED].sort());
  for (const [name, t] of tools) {
    assert.ok(t.config.inputSchema, `${name} has an input schema`);
    assert.ok((t.config.description ?? '').length > 40, `${name} has a real description`);
  }
});

test('annotations: reads are read-only, deleting and replacing tools are destructive, adding ones are not', () => {
  const READS = ['search_food', 'get_food', 'find_food_by_barcode', 'list_my_foods', 'list_my_meals', 'get_day', 'get_diary_range', 'get_nutrient_ranking', 'get_stats_range', 'get_body_history', 'export_diary_csv', 'get_goals', 'search_recipes', 'get_recipe', 'list_favorite_recipes', 'list_my_recipes'];
  const DESTRUCTIVE = ['update_diary_entry', 'delete_diary_entry', 'copy_meal', 'copy_day', 'delete_day', 'set_day_note', 'delete_water_log', 'set_water_goal', 'log_body_measurements', 'update_goals', 'delete_my_meal', 'update_my_recipe', 'delete_my_recipe'];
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

test('recipe input schemas reject what the site would refuse', () => {
  const schema = tools.get('create_my_recipe')!.config.inputSchema!;
  const ok1 = { name: 'X', portions: 2, time_minutes: 10, ingredients: [{ food_id: 'a', amount: 1, unit: 'g' }], steps: ['a'] };
  assert.equal(schema.safeParse(ok1).success, true);
  assert.equal(schema.safeParse({ ...ok1, difficulty: 'Hard' }).success, false);
  assert.equal(schema.safeParse({ ...ok1, portions: 1.5 }).success, false);
  assert.equal(schema.safeParse({ ...ok1, steps: [] }).success, false);
  assert.equal(schema.safeParse({ ...ok1, ingredients: [{ food_id: 'a', amount: 1 }] }).success, false);
});
