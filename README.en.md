# nagram-mcp

[🇨🇿 Česky](README.md) · **🇬🇧 English**

A self-hosted [MCP](https://modelcontextprotocol.io) server that connects an AI agent to your **[NaGram](https://nagram.cz)** food diary.

You say *"I ate 3 eggs and a banana"* — the agent searches the Czech food database, picks the right unit, and writes the entries into your real diary. The official app stays the source of truth, so everything else (charts, the watch sync, the meal plans) keeps working.

Built and tested with **Claude** (desktop, mobile and web via a custom connector), but it speaks standard MCP over HTTPS with OAuth 2.1, so any agent that supports remote MCP servers can connect — Claude Code, Codex or ChatGPT, for example. The server speaks protocol revision **2026-07-28** (stateless requests, `server/discover`) and answers clients that still send `initialize` the old way (2025-11-25 and earlier).

The architecture and the security model are taken from [kt-mcp](https://github.com/ochodnicky/kt-mcp), the same server for kaloricketabulky.cz; the NaGram client and the tools are written for NaGram's own API.

> ## Unofficial, and not affiliated with NaGram Nutrition s.r.o.
>
> nagram.cz is operated by **NaGram Nutrition s.r.o.**, who are not involved in
> this project and do not endorse it. There is no public API; the endpoints used
> here were read out of the site's own web app (`https://nagram.cz/api`) and may
> change or break without notice.
>
> This software is meant to automate access to **your own account** with **your
> own credentials**. Running it as a paid or multi-tenant service, or
> redistributing the food data it returns, is a different matter and is on you —
> check NaGram's terms first. The food and recipe databases are NaGram's.
>
> Keep the request rate human (the site allows 60 requests a minute per account
> and this server stays below it). Don't build a competing client on it.

> **Your account needs a password.** The server signs in with e-mail and password. An account created with *Google* or *Apple* sign-in has none until you set one: on nagram.cz choose "Zapomenuté heslo" (forgot password) for your e-mail. Signing in with Google/Apple keeps working next to it.

## What you can do with it

- **Log by talking.** "I had two eggs and a slice of bread for breakfast." The agent searches, reads each food's unit (g, ml or piece), default portion and named servings (slices, pieces, scoops), and logs it under the right meal.
- **Log your favourites.** "Add my usual oatmeal for breakfast." `list_my_foods` finds it among favourites or what you logged recently, with the quantity you used last time.
- **Dishes the database lacks.** "A schnitzel with potatoes in a restaurant, about 900 kcal and 40 g of protein." The agent creates an own food and logs it; the same dish is reused next time.
- **Log recipes.** NaGram has thousands of recipes. "Find a dinner under 500 kcal per portion with at least 35 g of protein" → `search_recipes`, then `log_recipe` with the portions you ate.
- **Repeat yesterday.** "Copy yesterday's lunch to today." (A whole-day copy replaces the target day on the site, so the server refuses it over a day with entries unless you confirm.)
- **Ask how your day goes.** "How much protein do I have left today?" — `get_day` returns totals against the day's goals, what is left, the water drunk and the activities from your watch.
- **Find out what gives you the most.** "Where does my protein come from?" The server adds up each nutrient per food exactly (a language model would slip) and never counts unknown values as zero.
- **Look at trends.** "How was my last month?" — one cheap request to the site's own statistics, plus the weight and body measurements history.
- **Correct and complete.** "That quark was 250 g, not 200." "Delete today's afternoon snack." "Move the apple to the snack." "Record my waist as 94 cm."
- **Adjust goals together.** The agent reads your goals, proposes numbers and writes them **only after you agree**.
- **Get the data into a spreadsheet.** "Export the last 30 days as CSV."

## Tools

Tools that **change the diary** are marked ✏️. The agent should call them only after you confirm whenever anything is ambiguous; writes are never retried blindly.

### Finding and logging food

| Tool | Purpose |
|---|---|
| `search_food` | Find foods by Czech name (accents and case ignored) or 13-digit EAN barcode. Each hit says what it is measured in (`g`, `ml` or `piece`), what its nutrition refers to (100 g, 100 ml or 1 piece) and its default portion with that portion's nutrition, and the named servings the site lists (`slice`, `piece`, `scoop`, `glass`, `portion`...) with the size of one. Returns the `food_id` the other tools need. |
| `get_food` | One food by `food_id`. |
| `find_food_by_barcode` | A packaged product by EAN. |
| `list_my_foods` | Favourites (`source: "favorites"`, default), what you logged most recently with the quantity you used last time (`"recent"`), or foods you created (`"own"`); optionally filtered by name. |
| `set_favorite_food` ✏️ | Mark / unmark a favourite. |
| `create_own_food` ✏️ | Add a food the database lacks, with nutrition per 100 g / 100 ml / 1 piece. It is stored on the site for your account only (status "Pending"); an identical one is reused, not duplicated. |
| `log_food` ✏️ | Write an eating record: `amount` with `unit` exactly as the food is measured (`3` + `piece` for eggs), `serving` with `count` (`slice` + `2`), or `portions` of its default portion. The diary stores only the resulting g, ml or pieces. A unit that does not match the food is **refused** instead of logged wrongly. Creates the meal slot when the day has none; a drink also gets its water log, like in the app. |
| `log_custom_food` ✏️ | `create_own_food` and `log_food` in one step, for a restaurant dish or a value off a label. |
| `log_recipe` ✏️ | Log a catalogue or own recipe as portions or as **grams** of the finished dish (`grams`, not both). The site only knows portions, so grams are converted with the weight of one portion of the cooked dish and the whole grams stay on the line as its label. |
| `list_my_meals` / `log_my_meal` ✏️ | Your saved meals ("moje jídla") with totals; write one into a day as a new meal block. |
| `create_my_meal` ✏️ | Create a saved meal from foods and amounts (the closest thing to your own recipe); the free-text `description` can hold the preparation steps. Built on a throw-away scratch day that is removed again; nothing is logged in the diary. A food can also be given as `serving` + `count`. |
| `save_meal_from_diary` ✏️ | Save a meal that is already in the diary under a name. |
| `delete_my_meal` ✏️ | Delete a saved meal (only saved meals are accepted, never a meal of a day). |

### What I ate (reading)

| Tool | Purpose |
|---|---|
| `get_day` | One day: meals with every line (`entry_id`, quantity, nutrients), totals, goals with what is left, water drunk, activities and energy figures from the site, the note and the weight. An empty day returns the default goals new days start from. |
| `get_diary_range` | The same for up to **14** days (`detail: "brief"` for an overview). Each day is reported as filled, empty or failed to load. |
| `get_nutrient_ranking` | Rank foods by the summed amount of one nutrient (energy, protein, carbohydrates, fat, fibre, sugars, saturated fat, salt) over up to **31** days. |
| `get_stats_range` | The site's own daily totals (energy, macros, water) for up to **90** days in one request, with averages over logged days. Needs **NaGram Premium**. |
| `get_body_history` | Weight and body measurements (muscle, body fat %, waist, hips, chest, thigh, arm) over up to a year. |
| `export_diary_csv` | Every line over up to **31** days as CSV (dot as decimal separator, unknown value = empty cell). |

### Changing the diary

| Tool | Purpose |
|---|---|
| `update_diary_entry` ✏️ | Change the quantity of one line (and keep a drink's water log in step; for a recipe in portions or `grams`) and/or move it to another meal of the same day. A food line also takes `serving` + `count`. |
| `delete_diary_entry` ✏️ | Delete one line with its water log; the meal goes when it was the last line. Re-reads the day to confirm. |
| `copy_meal` ✏️ | Copy a meal to another day or slot, as an extra block — or, with `replace`, over the target day's meal of that slot. Not idempotent. |
| `copy_day` ✏️ | Copy a whole day. The site **replaces the meals** of the target day (its note and plain water logs stay), so a target with entries is refused unless `replace: true`. |
| `delete_day` ✏️ | Delete a day with everything in it, plain water logs included. The site refuses a day with activities synced from a watch or phone; delete its entries one by one then. |
| `set_day_note` ✏️ | Set (or clear) the note of a day. |
| `log_water` ✏️ / `delete_water_log` ✏️ / `set_water_goal` ✏️ | Water that is not a food entry, and the drinking goal. |
| `log_body_measurements` ✏️ | Weight and body measurements for a day; only the given values change. |

### Goals and recipes

| Tool | Purpose |
|---|---|
| `get_goals` | The goals of a day, the defaults new days start from, the goal type, the activity level, the plan. Personal fields (e-mail, address, birth date) are never returned. |
| `update_goals` ✏️ | Change goals the way the app's form does: for one day or from that day on, and — when the day is today — the account defaults too. kcal and kJ are kept in step; only the given values change; the result shows before and after. |
| `search_recipes` / `get_recipe` | Search the public recipe catalogue (nutrition **per portion**, time, difficulty) by name and/or the site's filters (meals, diet, vegan/vegetarian, calories, time, difficulty, warm/cold, order by protein/calories/…, foods to include or leave out); one recipe with ingredients, steps and the **weight of the finished dish** (grams per portion and in total, nutrition per 100 g). |
| `list_recipe_filters` / `save_recipe_filter` ✏️ / `delete_recipe_filter` ✏️ | The recipe filters saved on the site ("Filtry"): list them, save a new one or replace one, delete one. `search_recipes` can apply one by name. |
| `list_modified_recipes` | The catalogue recipes you saved a modified version of ("Modifikované recepty"), with the original. Read-only. |
| `reorder_my_meals` ✏️ | Set the order of the saved meals ("moje jídla"). |
| `list_favorite_recipes` / `set_favorite_recipe` ✏️ | Favourite recipes. |
| `list_my_recipes` | The recipes you created yourself ("Mnou vytvořené"), newest first, with the weight of the finished dish and nutrition per 100 g. |
| `create_my_recipe` ✏️ | Create your own recipe ("Vytvořit recept"): name, portions, time, ingredients (foods with the quantity for the **whole** recipe, in each food's own unit) and cooking steps; optionally `finished_weight_g` (the weight of the whole cooked dish on the scale), difficulty, warm/cold, meals, resting time. Usable at once with `log_recipe`; visible to your account only (status Pending). An ingredient can also be given as `serving` + `count`. |
| `update_my_recipe` ✏️ / `delete_my_recipe` ✏️ | Change or delete a recipe of your own (catalogue recipes are refused). Ingredients and portions are changed together. A recipe that is already in the diary is saved as a new recipe (new `recipe_id` and `slug`) when changed. Lines already logged from a deleted recipe stay in the diary. |

Activities (from a watch or phone) are shown by `get_day`; the site's web app has no way to add them, so there is no tool for it.

### Prompts

| Prompt | What it does |
|---|---|
| `weekly_review` (`from`, `to` optional) | A weekly review (default: the last 7 days): energy and macros against goals, main protein sources, weight trend. |
| `log_favorite` (`food`, `amount`, `meal`, `date`) | Finds a favourite food and asks for confirmation before logging. |
| `plan_next_meal` (`meal`, `wishes` optional) | Looks at what is left of today's goals and suggests catalogue recipes that fit. |

### Examples: what you say and what the agent calls

| You say | The agent uses |
|---|---|
| "Log 3 eggs and 150 g of skyr for breakfast." | `search_food` → `log_food` ×2 |
| "Add my usual oatmeal for breakfast." | `list_my_foods` → `log_food` (or the `log_favorite` prompt) |
| "What have I eaten today, and how much protein is left?" | `get_day` |
| "What did I eat last week?" | `get_diary_range` (up to 14 days at a time) |
| "Which foods gave me the most protein this month?" | `get_nutrient_ranking` |
| "How was my last month in energy and weight?" | `get_stats_range` + `get_body_history` |
| "That quark was 250 g." | `get_day` → `update_diary_entry` |
| "Move the apple to the afternoon snack." | `get_day` → `update_diary_entry` (`meal_type`) |
| "Delete today's afternoon snack." | `get_day` → `delete_diary_entry` per line (after confirmation) |
| "Copy yesterday's lunch to today." | `copy_meal` |
| "Copy all of yesterday to tomorrow." | `copy_day` (refused over a non-empty day until you confirm `replace`) |
| "A restaurant schnitzel with potatoes, about 900 kcal." | `log_custom_food` |
| "Find a dinner under 500 kcal with 35 g of protein and log one portion." | `search_recipes` → `log_recipe` |
| "How is that recipe made?" | `get_recipe` |
| "I ate 220 g of the homemade pizza for dinner." | `log_recipe` (`grams`) |
| "Log my saved meal 'Rohlík s šunkou' for a snack." | `list_my_meals` → `log_my_meal` |
| "Record my weight as 81.7 kg." | `log_body_measurements` |
| "Set protein to 170 g." | `get_goals` → `update_goals` (after you agree) |
| "I drank 300 ml of water." | `log_water` |
| "Export the last 30 days as CSV." | `export_diary_csv` |
| "Give me a weekly review." | the `weekly_review` prompt |
| "What should I eat tonight?" | the `plan_next_meal` prompt |

### How writes are guarded

- Tools that change or delete a line **re-read the day first** and check that the `entry_id` is really on it. One line is changed or deleted per call.
- `log_food` checks the food's unit against yours **before** writing, so "2 eggs" can never become "2 g". It looks the food up by id, so an unknown id is an error and not a blank entry.
- `delete_diary_entry` re-reads the day afterwards and fails loudly if the line is still there.
- `copy_day` refuses a target that already has entries (the site would silently delete them) unless `replace: true`; the result says how many lines were replaced.
- Hydration: the site's web app writes a water log for every drink line; the API does not. This server does it too (and keeps it in step on update, delete and copy). If only that log fails, the diary line is kept and the result carries a warning.
- Every date is validated as a real calendar day before anything is sent. "Today" is the date in Europe/Prague.
- `log_food`, `log_recipe`, `copy_meal` and `log_my_meal` are marked as not idempotent, and their descriptions say so. After a timeout a write's error says it may have landed and should be checked with `get_day`.

### Recipes in grams

The site has no call that takes grams for a recipe. A recipe line is stored as a number of **portions** (`portion_size`, at most 4 decimals), and that alone decides the nutrition; `in_cooked_grams` is only a whole-number label the diary shows. So `log_recipe` / `update_diary_entry` with `grams` convert: `portions = grams / grams of one portion of the finished dish`, and send the portions plus the rounded grams as the label. The weight of one portion is, in this order:

1. the weight the recipe's author set ("Recept v gramech"; `finished_weight_g` on your own recipes), exact;
2. otherwise estimated from the ingredients the way the site's own diary dialog does (each ingredient times the site's cooking factor of its food category, for "Warm" recipes only). The site counts ingredients given in pieces or teaspoons at face value, so such an estimate can be well off; the answer carries a warning, and `finished_weight_g` fixes it.

A recipe with neither is refused for grams. Other site limits: portions are rounded to 4 decimals (about 0.01 % error at 220 g of a 150 g portion); the site keeps one recipe once per meal (a second `log_recipe` of the same recipe in the same meal is refused, use `update_diary_entry`); and a recipe already in the diary is saved as a new recipe (new `recipe_id` and `slug`) when changed, the old version staying behind the old lines.

### Limits, rate limit and cache

The site refuses more than **60 requests a minute** per account (HTTP 429). The server keeps itself at most 52 requests in any minute, sends everything through one queue and, if it still gets a 429, waits as long as the site asks (up to about a minute) before giving up with a clear error.

| Tool | Longest range |
|---|---|
| `get_diary_range` | 14 days |
| `export_diary_csv`, `get_nutrient_ranking` | 31 days |
| `get_stats_range` | 90 days (one request) |
| `get_body_history` | 366 days |

Only days with something logged are fetched (a month listing says which), so a range of mostly empty days is cheap. Days that are over are **kept in memory for 5 minutes**; today and the future are never cached, every write empties the cache, and the reads that verify a write bypass it. A change made outside this server (in the app) can take up to 5 minutes to show in past days.

Every request has a 20 s limit; a read-only tool also stops when the agent cancels the call. Writes are never abandoned half-way.

### Smoke test

The shape of the site's replies is inferred from observation, not documentation, and the site can change it. `scripts/smoke.mjs` runs the client against your real account to check it still understands them:

```bash
npm run build
export NAGRAM_EMAIL='you@example.com' NAGRAM_PASSWORD='your-password'
npm run smoke              # read-only
npm run smoke -- --write   # also the write paths, see below
```

With `--write`, every write happens on **two consecutive empty days at least 30 days ahead** (the script picks them and stops if it cannot find any). It logs, updates, moves and deletes foods and a recipe, checks that a drink's water log follows, copies a meal and a day, creates an own food, sets a note and a goal for that day — and removes all of it again (the test days are deleted, the test food is deleted). The only thing outside the test days is the latest weight record, which is saved again with its own value. It ends by checking the test days are empty. Today and earlier days are never modified. Exit code 1 means a check failed.

### Not implemented

Deliberately left out: administration, shopping cart, payments and subscriptions, circles and posts, account and password settings, photo/AI analysis of a plate (`analyze_image`), meal plans from a dietitian and their PDF export, recipe modifications ("modified recipes"), recipe photos, and editing or deleting your own foods (deleting could affect diary lines that use them). Activities cannot be added (the site's web app has no endpoint for it).

## How it works

nagram.cz is a Nuxt web app talking to a JSON API at `https://nagram.cz/api` with JWT bearer tokens (a short-lived access token and a rotating refresh token). There is no official or documented API — these endpoints were recovered from the site's own frontend JavaScript. See `src/nagram/client.ts` for the map and the behaviours it has to reproduce (meals as containers, the water mirror, the day copy that replaces).

```
Agent  ──OAuth 2.1──►  nagram-mcp  ──JWT──►  nagram.cz/api
       ──MCP/HTTPS─►
```

Two credentials, doing different jobs:

| Secret | Guards |
|---|---|
| `MCP_AUTH_PASSWORD` | Who may connect this server to an agent. You type it once in a browser during the OAuth consent step. |
| `NAGRAM_PASSWORD` | The nagram.cz account the tools write to. Never leaves the server. |

### What happens when you connect

You never create or copy a token by hand — OAuth does it for you:

1. You put your **nagram.cz login** (`NAGRAM_EMAIL` / `NAGRAM_PASSWORD`) and a **passphrase you invent** (`MCP_AUTH_PASSWORD`) into the server's environment (`.env`). The nagram.cz credentials stay on your server; the agent never sees them.
2. In your agent you add the connector URL, `https://<your-host>/mcp`. The agent introduces itself to your server: either by the URL of its metadata document (Client ID Metadata Document, used by Claude and Codex) or through dynamic client registration for older clients.
3. A browser page opens — your server's consent screen. You type `MCP_AUTH_PASSWORD` once.
4. Your server mints a unique, random access token and hands it to the agent, which stores it and refreshes it automatically. From then on every tool call is authenticated with that token.

Every person runs their own instance, so every token is theirs alone: your server knows only your diary and only mints tokens for whoever knows your passphrase.

## Local development

```bash
npm install
cp .env.example .env      # fill in your credentials
npm run build
npm test

set -a; source .env; set +a
PUBLIC_URL=https://localhost:8094 node dist/index.js
```

`GET /healthz` returns the resolved public MCP endpoint, which is the quickest way to confirm `PUBLIC_URL` is what you think it is.

## Self-hosting

> ⚠️ The server should run around the clock — on a PC that sleeps, scheduled logging fails. Details and recommendations in [HOSTING.md](HOSTING.md).

The reference deployment uses Docker, nginx, and a free Cloudflare Tunnel — no inbound port is opened on your host or router. Any other way of putting an HTTPS hostname in front of the container works too.

```
Cloudflare → cloudflared (host network) → 127.0.0.1:80 → nginx → nagram-mcp:8094
```

nginx publishes on the host loopback only and `cloudflared` dials out. The nginx config (`deploy/nginx.conf.template`) disables proxy buffering, without which Server-Sent Events would be held until the stream closed and tool calls would stall.

> If kt-mcp runs on the same host, mind that the stack binds `127.0.0.1:80` and uses fixed container names: only one nginx can own that port — move this server block into the shared nginx and drop the nginx service from the stack (see the comment at the top of `deploy/nginx.conf.template`).

**1. Create the tunnel** (once), in the Cloudflare Zero Trust dashboard → Networks → Tunnels: create a tunnel, copy the **tunnel token**, add a public hostname with service **`HTTP`** → **`localhost:80`**.

**2. Build the image**, from this directory: `docker compose build`.

**3. Deploy the stack.** `deploy/stack.yml` is the runtime compose file (works standalone or as a Portainer stack):

| Variable | Value |
|---|---|
| `NAGRAM_EMAIL` / `NAGRAM_PASSWORD` | Your nagram.cz login (with a password set, see above) |
| `MCP_HOSTNAME` | `<your-host>` — the bare hostname, no scheme |
| `MCP_AUTH_PASSWORD` | A long passphrase you choose (min 12 chars) |
| `PUBLIC_URL` | `https://<your-host>` — must match the tunnel hostname exactly |
| `TUNNEL_TOKEN` | From step 1 |

```bash
docker compose -p nagram-mcp --env-file ../.env -f stack.yml up -d     # from deploy/
```

**4. Check the deployment:** `./scripts/verify-deployment.sh https://<your-host>`

**5. Connect your agent.** In Claude: Settings → Connectors → Add custom connector → `https://<your-host>/mcp`; you enter `MCP_AUTH_PASSWORD` once. Other clients:

```bash
# Claude Code
claude mcp add --transport http nagram https://<your-host>/mcp

# Codex: add to ~/.codex/config.toml
#   [mcp_servers.nagram]
#   url = "https://<your-host>/mcp"
codex mcp login nagram
```

Every tool carries `readOnlyHint` / `destructiveHint` annotations, so a client can run reads without asking and confirm writes.

## Authentication

The server is its own OAuth 2.1 authorization server, implementing what the MCP spec requires of a protected resource:

- `/.well-known/oauth-protected-resource/mcp` (RFC 9728) and `/.well-known/oauth-authorization-server` (RFC 8414) discovery
- `/authorize`, `/token`, `/register`, `/revoke` — authorization code + PKCE (S256), refresh-token rotation, token revocation
- **Client ID Metadata Documents** with SSRF guards (https only, public addresses only, no redirects, at most 5 kB and 5 s); dynamic client registration stays for older clients, capped at 50 stored clients.
- The authorization response carries `iss` (RFC 9207) and tokens are bound to the `/mcp` resource (RFC 8707).

Access tokens live 30 days and are persisted to `/data` on a volume, so redeploying does not force you to reconnect; the state file stores only their SHA-256 hashes. `MCP_AUTH_PASSWORD` is the only way to obtain a token; brute force on `/authorize` is bounded to 10 wrong passwords and 100 requests per 15 minutes per client IP (nginx overwrites `X-Forwarded-For` with Cloudflare's verified client IP, and the app trusts exactly one proxy hop). `scripts/security-audit.sh` checks these properties against a deployment. Residual risks: anyone holding the passphrase has full access, and tokens cannot be revoked individually short of deleting `/data/oauth-state.json`.

## Caveats

- **Undocumented upstream.** NaGram guarantees nothing here; a web-app refactor could change payload shapes without warning. The client treats anything unexpected as missing (`null`) rather than guessing, and `npm run smoke` re-checks the contract.
- **The password stays on the server.** The server signs in with your e-mail and password and keeps only the short-lived tokens in memory; after a restart it signs in again.
- **One account per instance.** Two people, two containers.
- **Unknown is not zero.** The site leaves some nutrients empty (a food without fibre data). Those are `null`, totals report the known part and list the incomplete nutrients, and rankings flag foods with unknown lines.
- **Own foods are "Pending".** NaGram reviews foods users add; yours are usable immediately but are only visible to your account.
- **Recipe nutrition is per portion.** `nutrition_per_portion` is for one portion; logging N portions multiplies it by N. `ideal_portions` is the portion count the recipe was written for.
- **The drink list is copied from the web app's public config.** Foods in the two "drink" categories get a water log; if NaGram changes those categories, update `DRINK_CATEGORIES` in `src/nagram/client.ts`.
- **A copied whole day replaces the target's meals** (a behaviour of the site), which is why `copy_day` is guarded. A drink counted in *pieces* gets no water log (it has no volume), and the result says so.
- **Verified live, reversibly.** Every write path was exercised against a real account on empty test days and removed again. Not exercised: logging a recipe *modification*, a `bulk_update_goals` over many existing future days, and anything on a free (non-Premium) account — `get_stats_range` and changing the default goals need Premium and return a clear error otherwise.

## License

[MIT](LICENSE). The food database, the recipes and the nagram.cz service belong to NaGram Nutrition s.r.o. — this licence covers only the code in this repository.
