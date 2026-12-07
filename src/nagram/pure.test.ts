/** Arithmetic, parsing, ranking, CSV and date helpers: no network. All fixtures are synthetic. */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { entriesToCsv } from './export.js';
import { emptyNutrients, kcalToKj, kjToKcal, progressAgainstGoals, scaleNutrients, sumNutrients } from './nutrition.js';
import { parseDay, parseFood, parseStats, unitOf } from './parse.js';
import { rankNutrient } from './ranking.js';
import { summarizeStats } from './stats.js';
import type { DayOutcome, DiaryDay, DiaryEntry, Nutrients } from './types.js';
import { assertCalendarDate, daysBetween, enumerateDays, monthsBetween, normalizeText, num, pragueDate, round, shiftDate } from './util.js';

const n = (over: Partial<Nutrients> = {}): Nutrients => ({ ...emptyNutrients(), ...over });

const entry = (id: string, name: string, nutrients: Nutrients, over: Partial<DiaryEntry> = {}): DiaryEntry => ({
  entry_id: id, kind: 'food', item_id: `item-${name}`, name, amount: 100, unit: 'g', nutrients, approximate: false, sub_food_category: null, ...over,
});

const day = (date: string, entries: DiaryEntry[]): DiaryDay => ({
  date, exists: true, meals: [{ meal_id: 'm', meal_type: 'Lunch', entries }], goals: null, note: null, water_goal_ml: 2000, water_logs: [], activities: [], calories_burned: null, basal_calories: null, weight: null,
});

test('unknown is never zero: sums report the known part and name the incomplete nutrients', () => {
  const { totals, incomplete } = sumNutrients([n({ kcal: 100, fiber: 2 }), n({ kcal: 50, fiber: null }), n({ kcal: null })]);
  assert.equal(totals.kcal, 150);
  assert.equal(totals.fiber, 2);
  assert.equal(totals.salt, null, 'nobody knew the salt');
  assert.deepEqual(incomplete.sort(), ['fiber', 'kcal']);
  assert.deepEqual(sumNutrients([]).totals, emptyNutrients());
});

test('scaling rounds away float noise and keeps null', () => {
  const s = scaleNutrients(n({ kcal: 60, protein: null, fat: 0.2 }), 1.4);
  assert.equal(s.kcal, 84);
  assert.equal(s.protein, null);
  assert.equal(s.fat, 0.3);
  assert.equal(round(0.1 + 0.2, 1), 0.3);
});

test('goal progress: remaining and percent only when both sides are known', () => {
  const p = progressAgainstGoals(n({ kcal: 1500, protein: 90 }), { kcal: 2000, kilojoules: null, protein: 150, carbohydrates: null, fat: null, fiber: null, sugars: null, saturated_fat: null, salt: null });
  assert.deepEqual(p.kcal, { actual: 1500, goal: 2000, remaining: 500, percent: 75 });
  assert.deepEqual(p.protein, { actual: 90, goal: 150, remaining: 60, percent: 60 });
  assert.equal(p.fat, undefined, 'neither actual nor goal');
  assert.equal(progressAgainstGoals(n(), null).kcal, undefined);
});

test('kcal and kJ conversions round-trip at the site\'s factor', () => {
  assert.equal(kcalToKj(2000), 8368);
  assert.equal(kjToKcal(8368), 2000);
});

test('the site\'s decimal strings parse; absent and junk values are null, not 0', () => {
  assert.equal(num('75.5'), 75.5);
  assert.equal(num('1 043,5'), 1043.5);
  assert.equal(num(null), null);
  assert.equal(num(''), null);
  assert.equal(num('abc'), null);
  assert.equal(num(Number.NaN), null);
  assert.equal(unitOf('Gram'), 'g');
  assert.equal(unitOf('Milliliter'), 'ml');
  assert.equal(unitOf('Piece'), 'piece');
  assert.equal(unitOf('Teaspoon'), 'teaspoon', 'an unknown unit is passed through, not guessed');
});

test('search text is accent-free and lower-case like the site\'s own box', () => {
  assert.equal(normalizeText('  Kuřecí ŠUNKA '), 'kureci sunka');
});

test('dates: validation, shifting, ranges and months, independent of the machine\'s time zone', () => {
  assert.equal(assertCalendarDate('2028-02-29'), '2028-02-29');
  assert.throws(() => assertCalendarDate('2027-02-29'));
  assert.throws(() => assertCalendarDate('29.02.2028'));
  assert.equal(shiftDate('2026-12-31', 1), '2027-01-01');
  assert.equal(shiftDate('2026-03-01', -1), '2026-02-28');
  assert.equal(daysBetween('2026-11-01', '2026-11-08'), 7);
  assert.deepEqual(enumerateDays('2026-11-29', '2026-12-02'), ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02']);
  assert.deepEqual(monthsBetween('2026-11-29', '2027-01-02'), [{ year: 2026, month: '11' }, { year: 2026, month: '12' }, { year: 2027, month: '01' }]);
  assert.equal(pragueDate(new Date('2026-12-31T23:30:00Z')), '2027-01-01', 'Prague is already in the next day');
  assert.equal(pragueDate(new Date('2026-07-01T21:59:00Z')), '2026-07-01');
  assert.equal(pragueDate(new Date('2026-07-01T22:01:00Z')), '2026-07-02');
});

test('a catalogue food: unit, basis, default portion and its nutrition; own foods start Pending', () => {
  const f = parseFood({ guid: 'g1', name: 'Skyr', calories: '60.0', weight_units: 'Gram', amount: '100.0', status: 'Pending', package_size: 140, portion_size: '140.0', macro_specification: 'approximate_values', protein: '11.0', carbohydrates: '4.0', fat: '0.2', fiber: null, sugars: null, saturated_fats: '0.1', salt: '0.1', is_own: true, last_inserted_amount: 150 })!;
  assert.equal(f.unit, 'g');
  assert.equal(f.per_amount, 100);
  assert.equal(f.per_portion?.kcal, 84);
  assert.equal(f.nutrients.fiber, null);
  assert.equal(f.approximate, true);
  assert.equal(f.last_amount, 150);
  assert.equal(parseFood({ name: 'no id' }), null);
});

test('a day payload: lines from both lists, goals, water, activities; an empty-day stub parses', () => {
  const d = parseDay('2026-11-10', {
    guid: 'd', note: '', water_intake_goal: 2000, calories_burned: 95, basal_calories: 2138, weight: '82.4',
    day_goals: { kilojoules: 8368, calories: 2000, protein: 150 },
    meals: [{ guid: 'm1', meal_type: 'Breakfast', ingredients: [{ guid: 'i1', ingredient_guid: 'f1', name: 'Vejce', amount: '2.0', weight_units: 'Piece', calories: 151, protein: 12.4, sugars: null }], recipes: [{ guid: 'r1', recipe_guid: 'rc', name: 'Kuře', portion_size: '1.5000', calories_in_total: 600 }] }],
    water_intake_logs: [{ guid: 'w1', amount: 350, log_name: 'Pivo', ingredient_guid: 'i1' }],
    activity_logs: [{ guid: 'a1', activity: 'walking', time_minutes: 60, energy_burnt: '205.0', energy_unit: 'calories', steps: null }],
  }, true);
  assert.equal(d.meals[0]?.entries.length, 2);
  assert.equal(d.meals[0]?.entries[0]?.amount, 2);
  assert.equal(d.meals[0]?.entries[0]?.nutrients.sugars, null);
  assert.equal(d.meals[0]?.entries[1]?.unit, 'portion');
  assert.equal(d.goals?.kcal, 2000);
  assert.equal(d.goals?.fat, null);
  assert.equal(d.water_logs[0]?.entry_id, 'i1');
  assert.equal(d.activities[0]?.energy_burnt, 205);
  assert.equal(d.weight, 82.4);
  const stub = parseDay('2027-01-01', { water_intake_goal: 2000, has_body_comp: false, weight: 0 }, false);
  assert.equal(stub.exists, false);
  assert.deepEqual(stub.meals, []);
  assert.equal(parseDay('2027-01-01', null, false).water_goal_ml, null);
});

test('weight_trend series are regrouped per day; junk points are skipped', () => {
  const s = parseStats({ macros: { calories: [{ x: '2026-11-10', y: 2000.04 }, { x: 'x', y: null }, { y: 1 }], total_water_intake: [{ x: '2026-11-10', y: 1.234 }], weight: [{ x: '2026-11-10', y: 82.4 }] } });
  assert.equal(s.days.length, 1);
  assert.equal(s.days[0]?.nutrients.kcal, 2000);
  assert.equal(s.days[0]?.water_l, 1.23);
  assert.deepEqual(parseStats(null), { days: [], weights: [] });
});

test('stats summary leaves today and empty days out of the averages', () => {
  const days = [
    { date: '2026-11-08', nutrients: n({ kcal: 2000, protein: 100 }), water_l: 2 },
    { date: '2026-11-09', nutrients: n({ kcal: 1000, protein: null }), water_l: null },
    { date: '2026-11-10', nutrients: n({ kcal: 0, protein: 0 }), water_l: 0 },
    { date: '2026-11-11', nutrients: n({ kcal: 500, protein: 30 }), water_l: 0.5 },
  ];
  const s = summarizeStats(days, '2026-11-11');
  assert.equal(s.days_averaged, 2);
  assert.equal(s.today_excluded, true);
  assert.equal(s.average.kcal, 1500);
  assert.equal(s.average.protein, 100, 'the day that did not know protein does not pull it down');
  assert.equal(s.average_water_l, 2);
  assert.equal(summarizeStats([], '2026-11-11').average.kcal, null);
});

test('ranking adds up per food across days, counts unknown lines, and ignores empty and failed days', () => {
  const outcomes: DayOutcome[] = [
    { date: '2026-11-09', status: 'filled', day: day('2026-11-09', [entry('1', 'Skyr', n({ protein: 22 })), entry('2', 'Rýže', n({ protein: 4 }))]) },
    { date: '2026-11-10', status: 'filled', day: day('2026-11-10', [entry('3', 'Skyr', n({ protein: 11 })), entry('4', 'Skyr', n({ protein: null })), entry('5', 'Pivo', n({ protein: 0 }))]) },
    { date: '2026-11-11', status: 'empty' },
    { date: '2026-11-12', status: 'error', error: 'boom' },
  ];
  const r = rankNutrient(outcomes, 'protein', 5);
  assert.deepEqual(r.ranking.map(i => [i.name, i.total, i.lines, i.unknown_lines]), [['Skyr', 33, 3, 1], ['Rýže', 4, 1, 0]]);
  assert.equal(r.grand_total, 37);
  assert.deepEqual(r.days, { filled: 2, empty: 1, failed: 1 });
  assert.deepEqual(r.failed_days, [{ date: '2026-11-12', error: 'boom' }]);
  assert.equal(r.unit, 'g');
  assert.equal(rankNutrient(outcomes, 'kcal', 1).unit, 'kcal');
  assert.equal(rankNutrient(outcomes, 'protein', 1).ranking.length, 1);
});

test('CSV: header, unknown as an empty cell, quoting, and formula injection defused', () => {
  const outcomes: DayOutcome[] = [{ date: '2026-11-10', status: 'filled', day: day('2026-11-10', [entry('1', 'Chléb, žitný "tmavý"', n({ kcal: 120.5, protein: null })), entry('2', '=HYPERLINK("x")', n({ kcal: 1 }))]) }, { date: '2026-11-11', status: 'empty' }];
  const { csv, rows } = entriesToCsv(outcomes);
  const lines = csv.trim().split('\n');
  assert.equal(rows, 2);
  assert.equal(lines[0], 'date,meal,type,name,amount,unit,kcal,protein,carbohydrates,fat,fiber,sugars,saturated_fat,salt');
  assert.equal(lines[1], '2026-11-10,Oběd,food,"Chléb, žitný ""tmavý""",100,g,120.5,,,,,,,');
  assert.ok(lines[2]?.includes(`"'=HYPERLINK(""x"")"`) || lines[2]?.includes("'=HYPERLINK"), 'a leading = is defused');
});
