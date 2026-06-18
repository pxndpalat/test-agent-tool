import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import mysql from "mysql2/promise";
dotenv.config();
const app = express();
const port = Number(process.env.PORT ?? 8081);
const publicBaseUrl = process.env.PUBLIC_BASE_URL ?? `http://localhost:${port}`;
const apiKey = process.env.TEXT_TO_SQL_API_KEY;
const llmBaseUrl = trimTrailingSlash(process.env.LLM_BASE_URL ?? "https://openrouter.ai/api/v1");
const llmApiKey = process.env.LLM_API_KEY;
const llmModel = process.env.LLM_MODEL ?? "openai/gpt-4o-mini";
const openRouterReferer = process.env.OPENROUTER_HTTP_REFERER;
const openRouterTitle = process.env.OPENROUTER_APP_TITLE ?? "Open WebUI Text-to-SQL Tool";
const databaseUrl = process.env.DATABASE_URL;
const defaultDialect = parseEnvDialect(process.env.DB_DIALECT);
const dbSchemas = (process.env.DB_SCHEMAS ?? "")
    .split(",")
    .map((schema) => schema.trim())
    .filter(Boolean);
const schemaCacheTtlMs = Number(process.env.SCHEMA_CACHE_TTL_MS ?? 60_000);
let cachedSchema;
app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(authenticate);
app.get("/", (_req, res) => {
    res.json({
        name: "Open WebUI Text-to-SQL Tool",
        openapi: `${publicBaseUrl}/openapi.json`,
        health: `${publicBaseUrl}/health`
    });
});
app.get("/health", (_req, res) => {
    res.json({
        ok: true,
        llmConfigured: Boolean(llmBaseUrl && llmApiKey && llmModel),
        databaseConfigured: Boolean(databaseUrl),
        dialect: defaultDialect
    });
});
app.get("/openapi.json", (_req, res) => {
    res.json(buildOpenApiDocument());
});
app.post("/tools/text-to-sql", asyncHandler(async (req, res) => {
    const input = parseTextToSqlRequest(req.body);
    const schema = input.schema || (databaseUrl ? await getMysqlSchemaDescription() : "");
    if (!schema) {
        throw new HttpError(400, "schema is required when DATABASE_URL is not configured");
    }
    const generated = await generateSql({
        question: input.question,
        schema,
        dialect: input.dialect
    });
    const sql = normalizeSql(generated.sql);
    assertReadOnlySql(sql);
    const response = {
        sql,
        dialect: input.dialect,
        explanation: generated.explanation,
        executed: false
    };
    if (input.execute) {
        const execution = await executeReadOnlySql(sql, input.maxRows);
        response.executed = true;
        response.rows = execution.rows;
        response.rowCount = execution.rowCount;
    }
    res.json(response);
}));
app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) {
        res.status(err.status).json({ error: err.message });
        return;
    }
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
});
app.listen(port, "0.0.0.0", () => {
    console.log(`Text-to-SQL tool server listening on ${port}`);
});
function authenticate(req, res, next) {
    if (!apiKey || ["/", "/health", "/openapi.json"].includes(req.path)) {
        next();
        return;
    }
    const bearerToken = req.header("authorization")?.replace(/^Bearer\s+/i, "");
    const headerApiKey = req.header("x-api-key");
    if (bearerToken === apiKey || headerApiKey === apiKey) {
        next();
        return;
    }
    res.status(401).json({ error: "Unauthorized" });
}
function parseTextToSqlRequest(body) {
    const question = requireString(body.question, "question");
    const schema = typeof body.schema === "string" && body.schema.trim()
        ? body.schema.trim()
        : "";
    const dialect = parseDialect(body.dialect);
    const execute = body.execute === true;
    const maxRows = parseMaxRows(body.maxRows);
    return { question, schema, dialect, execute, maxRows };
}
function requireString(value, field) {
    if (typeof value !== "string" || !value.trim()) {
        throw new HttpError(400, `${field} is required`);
    }
    return value.trim();
}
function parseDialect(value) {
    if (value === undefined || value === null || value === "") {
        return defaultDialect;
    }
    const allowed = ["mysql"];
    if (typeof value === "string" && allowed.includes(value)) {
        return value;
    }
    throw new HttpError(400, `dialect must be one of: ${allowed.join(", ")}`);
}
function parseEnvDialect(value) {
    const allowed = ["mysql"];
    if (!value) {
        return "mysql";
    }
    if (allowed.includes(value)) {
        return value;
    }
    throw new Error(`DB_DIALECT must be one of: ${allowed.join(", ")}`);
}
function parseMaxRows(value) {
    if (value === undefined || value === null || value === "") {
        return 50;
    }
    const maxRows = Number(value);
    if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > 500) {
        throw new HttpError(400, "maxRows must be an integer from 1 to 500");
    }
    return maxRows;
}
async function generateSql(input) {
    if (!llmBaseUrl || !llmApiKey || !llmModel) {
        throw new HttpError(503, "LLM_BASE_URL, LLM_API_KEY, and LLM_MODEL must be configured to generate SQL");
    }
    const response = await fetch(`${llmBaseUrl}/chat/completions`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            ...(llmApiKey ? { authorization: `Bearer ${llmApiKey}` } : {}),
            ...(openRouterReferer ? { "HTTP-Referer": openRouterReferer } : {}),
            ...(openRouterTitle ? { "X-OpenRouter-Title": openRouterTitle } : {})
        },
        body: JSON.stringify({
            model: llmModel,
            temperature: 0,
            response_format: { type: "json_object" },
            messages: [
                {
                    role: "system",
                    content: "You are a text-to-SQL compiler. Return JSON only with keys sql and explanation. Generate exactly one read-only query. Use only SELECT or WITH. Do not use DDL, DML, transactions, stored procedures, comments, markdown, or multiple statements. Use only tables and columns present in the provided schema."
                },
                {
                    role: "user",
                    content: [
                        `Dialect: ${input.dialect}`,
                        "Database schema:",
                        input.schema,
                        "User question:",
                        input.question
                    ].join("\n\n")
                }
            ]
        })
    });
    if (!response.ok) {
        const text = await response.text();
        throw new HttpError(502, `LLM request failed with ${response.status}: ${text.slice(0, 500)}`);
    }
    const data = (await response.json());
    const content = data.choices?.[0]?.message?.content;
    if (!content) {
        throw new HttpError(502, "LLM response did not include message content");
    }
    const parsed = parseJsonObject(content);
    const sql = requireString(parsed.sql, "sql");
    const explanation = typeof parsed.explanation === "string"
        ? parsed.explanation.trim()
        : "Generated SQL query.";
    return { sql, explanation };
}
async function getMysqlSchemaDescription() {
    if (defaultDialect !== "mysql") {
        return "";
    }
    if (cachedSchema && cachedSchema.expiresAt > Date.now()) {
        return cachedSchema.value;
    }
    if (!databaseUrl) {
        return "";
    }
    const connection = await mysql.createConnection(databaseUrl);
    try {
        const schemaFilter = dbSchemas.length
            ? "table_schema in (?)"
            : "table_schema = database()";
        const [rows] = await connection.query(`
      select table_schema, table_name, column_name, data_type, is_nullable
      from information_schema.columns
      where ${schemaFilter}
      order by table_schema, table_name, ordinal_position
      `, dbSchemas.length ? [dbSchemas] : []);
        const grouped = new Map();
        for (const row of rows) {
            const table = `${row.table_schema}.${row.table_name}`;
            const columns = grouped.get(table) ?? [];
            columns.push(`${row.column_name} ${row.data_type}${row.is_nullable === "NO" ? " not null" : ""}`);
            grouped.set(table, columns);
        }
        const schema = [...grouped.entries()]
            .map(([table, columns]) => `table ${table} (${columns.join(", ")})`)
            .join("\n");
        cachedSchema = { value: schema, expiresAt: Date.now() + schemaCacheTtlMs };
        return schema;
    }
    finally {
        await connection.end();
    }
}
async function executeReadOnlySql(sql, maxRows) {
    if (!databaseUrl) {
        throw new HttpError(400, "DATABASE_URL is required when execute is true");
    }
    if (defaultDialect !== "mysql") {
        throw new HttpError(400, "SQL execution currently supports mysql only");
    }
    const connection = await mysql.createConnection(databaseUrl);
    try {
        await connection.query("start transaction read only");
        const limitedSql = `select /*+ MAX_EXECUTION_TIME(10000) */ * from (${sql}) as text_to_sql_result limit ${maxRows}`;
        const [rows] = await connection.query(limitedSql);
        await connection.query("rollback");
        return {
            rows,
            rowCount: rows.length
        };
    }
    catch (error) {
        await connection.query("rollback").catch(() => undefined);
        throw error;
    }
    finally {
        await connection.end();
    }
}
function normalizeSql(sql) {
    const withoutFence = sql
        .trim()
        .replace(/^```(?:sql)?/i, "")
        .replace(/```$/i, "")
        .trim();
    const withoutTrailingSemicolon = withoutFence.replace(/;\s*$/, "").trim();
    if (withoutTrailingSemicolon.includes(";")) {
        throw new HttpError(400, "Generated SQL must contain a single statement");
    }
    return withoutTrailingSemicolon;
}
function assertReadOnlySql(sql) {
    const lowered = sql.toLowerCase();
    if (!/^\s*(select|with)\b/.test(lowered)) {
        throw new HttpError(400, "Only SELECT or WITH queries are allowed");
    }
    const forbiddenWords = [
        "alter",
        "analyze",
        "attach",
        "call",
        "copy",
        "create",
        "delete",
        "detach",
        "drop",
        "execute",
        "grant",
        "insert",
        "merge",
        "replace",
        "revoke",
        "truncate",
        "update",
        "vacuum"
    ];
    for (const word of forbiddenWords) {
        if (new RegExp(`\\b${word}\\b`, "i").test(sql)) {
            throw new HttpError(400, `Read-only SQL cannot contain ${word}`);
        }
    }
}
function parseJsonObject(content) {
    const cleaned = content
        .trim()
        .replace(/^```(?:json)?/i, "")
        .replace(/```$/i, "")
        .trim();
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
        throw new HttpError(502, "LLM response was not valid JSON");
    }
    try {
        return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    }
    catch {
        throw new HttpError(502, "LLM response was not valid JSON");
    }
}
function buildOpenApiDocument() {
    const securitySchemes = apiKey
        ? {
            ApiKeyAuth: {
                type: "apiKey",
                in: "header",
                name: "x-api-key"
            }
        }
        : undefined;
    return {
        openapi: "3.0.3",
        info: {
            title: "Text-to-SQL Tool Server",
            version: "0.1.0",
            description: "OpenAPI tool server for Open WebUI. Converts natural language questions into read-only SQL, and can optionally execute against MySQL."
        },
        servers: [{ url: publicBaseUrl }],
        paths: {
            "/tools/text-to-sql": {
                post: {
                    operationId: "text_to_sql",
                    summary: "Convert a natural language question into read-only SQL",
                    description: "Use this tool when a user asks a data question that should be answered from a SQL database. Provide schema if DATABASE_URL is not configured. Set execute=true only when the user wants query results.",
                    ...(apiKey ? { security: [{ ApiKeyAuth: [] }] } : {}),
                    requestBody: {
                        required: true,
                        content: {
                            "application/json": {
                                schema: {
                                    type: "object",
                                    required: ["question"],
                                    properties: {
                                        question: {
                                            type: "string",
                                            description: "The user's natural language data question."
                                        },
                                        schema: {
                                            type: "string",
                                            description: "Optional database schema. Required when DATABASE_URL is not configured."
                                        },
                                        dialect: {
                                            type: "string",
                                            enum: ["mysql"],
                                            default: defaultDialect
                                        },
                                        execute: {
                                            type: "boolean",
                                            default: false,
                                            description: "When true, execute the generated read-only SQL against MySQL."
                                        },
                                        maxRows: {
                                            type: "integer",
                                            minimum: 1,
                                            maximum: 500,
                                            default: 50
                                        }
                                    }
                                }
                            }
                        }
                    },
                    responses: {
                        "200": {
                            description: "Generated SQL and optional query rows",
                            content: {
                                "application/json": {
                                    schema: {
                                        type: "object",
                                        required: ["sql", "dialect", "explanation", "executed"],
                                        properties: {
                                            sql: { type: "string" },
                                            dialect: { type: "string" },
                                            explanation: { type: "string" },
                                            executed: { type: "boolean" },
                                            rows: {
                                                type: "array",
                                                items: { type: "object", additionalProperties: true }
                                            },
                                            rowCount: { type: "integer" }
                                        }
                                    }
                                }
                            }
                        },
                        "400": { description: "Invalid request or unsafe SQL" },
                        "502": { description: "LLM provider error" },
                        "503": { description: "LLM provider is not configured" }
                    }
                }
            }
        },
        components: securitySchemes ? { securitySchemes } : {}
    };
}
function asyncHandler(handler) {
    return (req, res, next) => {
        handler(req, res, next).catch(next);
    };
}
function trimTrailingSlash(value) {
    return value.replace(/\/+$/, "");
}
class HttpError extends Error {
    status;
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}
