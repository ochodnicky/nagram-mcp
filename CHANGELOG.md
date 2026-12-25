# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the version is
0.x, a minor bump may change behaviour that clients rely on.

## [Unreleased]

### Fixed

- A recipe line written in grams keeps its gram label in step when its portions are changed (the site would otherwise keep showing the old grams). Logging a recipe that is already in the same meal now says so instead of passing on the site's bare "Recipe already added".
- `search_recipes` listed every catalogue recipe twice (once more as the variant made for another diet). It now asks for the "Without restrictions" list, as the site's own page does.

### Added

- Servings by piece, slice, scoop, portion and the like, as in NaGram 4.1.0. Foods carry `servings` (the site's `serving_options`: kind, Czech name, size of one in the food's unit, `estimate` when the site has low confidence), and `log_food`, `update_diary_entry`, `create_my_meal`, `create_my_recipe` and `update_my_recipe` take `serving` with `count`. The site stores only the resulting quantity, so the diary still shows g, ml or pieces.
- Recipes in grams. `log_recipe` takes `grams` (of the finished dish) instead of `portions`, and `update_diary_entry` takes `grams` for a recipe line. The site only records portions, so grams are converted with the weight of one portion of the cooked dish (4 decimals) and the whole grams are kept as the line's label, which is what the site's diary shows. `get_day` / `get_diary_range` give each recipe line as `logged_in` ("grams" or "portions"), `portions`, `grams` and `grams_per_portion`; `amount` and `unit` are unchanged. The line stays tied to the recipe and its nutrition.
- `get_recipe` and `list_my_recipes` (and the other recipe lists, when the recipe has one set) carry `weight`: grams per portion, total grams and nutrition per 100 g. The weight is the one set on the recipe, else estimated from the ingredients the way the site does it (cooking factors for "Warm" recipes; pieces and teaspoons count at face value there, and the answer says so). A recipe with neither is refused for grams. `create_my_recipe` / `update_my_recipe` take `finished_weight_g` (the weight of the whole cooked dish) so grams are exact.
- `search_recipes` takes the site's filters (diet, vegan/vegetarian, meal, calories and time ranges, difficulty, warm/cold, order, foods to include / leave out / "at home"), works with a filter alone, and pages with `offset`. 45 tools in total.
- Saved recipe filters ("Filtry"): `list_recipe_filters`, `save_recipe_filter`, `delete_recipe_filter`; `search_recipes` can apply one with `saved_filter`. Ranges stay inside the site's sliders (10-120 min, 50-850 kcal), and foods are not kept in a saved filter (the site's own form can).
- `list_modified_recipes`: the modified recipes ("Modifikované recepty"), read-only.
- `reorder_my_meals`: the order of the saved meals ("moje jídla").
- Own recipes ("Vytvořit recept" / "Mnou vytvořené"): `list_my_recipes`, `create_my_recipe`, `update_my_recipe`, `delete_my_recipe`. Ingredient quantities are for the whole recipe (the site stores them per portion); they are validated before anything is written. 40 tools in total.
- `create_my_meal`, `save_meal_from_diary` and `delete_my_meal`: create and remove saved meals ("moje jídla") from foods and amounts, with a free-text description for preparation steps. 36 tools in total.

### Fixed

- Own-food figures are rounded to one decimal before they are sent; the site refuses more.
- ChatGPT's client metadata document (private_key_jwt with `none` supported) is accepted as a public client.

## [0.1.0] - 2026-12-07

First release: a self-hosted MCP server for [nagram.cz](https://nagram.cz), built
on the architecture and the OAuth 2.1 authorization server of
[kt-mcp](https://github.com/ochodnicky/kt-mcp) (MCP 2026-07-28 and 2025-era
clients, Client ID Metadata Documents, hashed token store), with a new client and
tool set for NaGram's own API.

### Added

- **33 tools** for finding and logging food (`search_food`, `get_food`,
  `find_food_by_barcode`, `list_my_foods`, `create_own_food`, `log_food`,
  `log_custom_food`, `log_recipe`, `list_my_meals`, `log_my_meal`,
  `set_favorite_food`), reading the diary (`get_day`, `get_diary_range`,
  `get_nutrient_ranking`, `get_stats_range`, `get_body_history`,
  `export_diary_csv`), changing it (`update_diary_entry`, `delete_diary_entry`,
  `copy_meal`, `copy_day`, `delete_day`, `set_day_note`, `log_water`,
  `delete_water_log`, `set_water_goal`, `log_body_measurements`), goals
  (`get_goals`, `update_goals`) and recipes (`search_recipes`, `get_recipe`,
  `list_favorite_recipes`, `set_favorite_recipe`), and 3 prompts
  (`weekly_review`, `log_favorite`, `plan_next_meal`).
- Units are explicit: every food is measured in `g`, `ml` or `piece`; `log_food`
  refuses an amount whose unit does not match the food instead of logging
  "2 eggs" as 2 g, and accepts `portions` of the default portion.
- Drinks get the water log the web app writes for them (the API does not), kept
  in step on update, delete and copy.
- `copy_day` refuses a target that already has entries (the site replaces the
  target day) unless `replace: true`.
- A request queue with a rolling-window limiter (the site allows 60 requests a
  minute per account), 429 back-off, a 5-minute cache of past days, a month
  listing so empty days cost nothing, and access/refresh token handling with
  single-flight login.
- `scripts/smoke.mjs`: a live check of the client against a real account; with
  `--write` it exercises every write path on two empty days 30+ days ahead and
  removes everything it created.
- Documentation in Czech and English.
