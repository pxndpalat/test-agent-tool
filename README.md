# Open WebUI Text-to-SQL Tool

Small Express + TypeScript OpenAPI tool server for Open WebUI.

## Run

```bash
cp .env.example .env
docker compose up --build
```

Open WebUI:

```text
http://localhost:3000
```

Tool server:

```text
http://localhost:8081
http://localhost:8081/openapi.json
```

## Add to Open WebUI

For a personal/user tool server, add this URL in `Settings > Tools`:

```text
http://localhost:8081
```

For a global/admin tool server from inside the Open WebUI container, use:

```text
http://text-to-sql-tool:8081
```

## Environment

Set an OpenAI-compatible LLM endpoint:

```env
LLM_BASE_URL=https://openrouter.ai/api/v1
LLM_API_KEY=sk-or-v1-your-openrouter-api-key
LLM_MODEL=openai/gpt-4o-mini
OPENROUTER_HTTP_REFERER=http://localhost:3000
OPENROUTER_APP_TITLE=Open WebUI Text-to-SQL Tool
```

To execute read-only MySQL queries, also set:

```env
DATABASE_URL=mysql://user:password@host.docker.internal:3306/dbname
DB_DIALECT=mysql
DB_SCHEMAS=
```

`LLM_API_KEY` must be a real OpenRouter API key. When `DATABASE_URL` is configured, the tool reads MySQL schema metadata from `information_schema`. Leave `DB_SCHEMAS` empty to use the database selected in `DATABASE_URL`, or set comma-separated database names. Otherwise, the caller must provide `schema` in the request.

## API

```bash
curl -X POST http://localhost:8081/tools/text-to-sql \
  -H 'content-type: application/json' \
  -d '{
    "question": "top 10 customers by revenue this month",
    "schema": "table app.orders (id bigint, customer_id bigint, total decimal, created_at datetime)",
    "dialect": "mysql",
    "execute": false
  }'
```

The server only accepts one `SELECT` or `WITH` statement. Execution is currently MySQL-only and runs inside a read-only transaction with a row limit.
