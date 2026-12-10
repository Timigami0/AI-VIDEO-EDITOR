# Configuration Guide

Configuration is loaded by `src/core/config/config.ts` from environment variables (or `.env`, which is gitignored).

## Key Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `AI_LAB_ENV` | `development` | `development \| test \| production` |
| `AI_LAB_LOG_LEVEL` | `info` | `debug \| info \| warn \| error` |
| `AI_LAB_DATA_DIR` | `./data` | Root directory for local SQLite DB & local asset cache |
| `AI_LAB_DB_PATH` | `./data/ai-lab.db` | SQLite metadata database path (or `:memory:` in tests) |
| `AI_LAB_ASSET_ROOT` | `./data/assets` | Local asset store root (used before Google Drive integration) |
| `AI_LAB_ALLOW_PAID_SERVICES` | `false` | Must stay `false` under zero-spend policy |
| `AI_LAB_ALLOW_UNKNOWN_COST` | `false` | Must stay `false`; unknown costs are blocked |
| `AI_LAB_AI_PROVIDER` | `mock` | `mock \| gemini_free_tier` |
| `GEMINI_API_KEY` | `""` | Required only when `AI_LAB_AI_PROVIDER=gemini_free_tier` |

## Secret Hygiene
- Never commit `.env`, OAuth tokens, or API keys.
- All logs pass through `redactSecrets()` in `src/core/logging/logger.ts`.
