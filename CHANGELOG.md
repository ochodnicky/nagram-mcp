# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the version is
0.x, a minor bump may change behaviour that clients rely on.

## [Unreleased]

### Added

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
