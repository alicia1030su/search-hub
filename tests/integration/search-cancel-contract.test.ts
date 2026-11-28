import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../apps/api/src/app.js";
import { createContext, type AppContext } from "../../apps/api/src/context.js";
import { loadConfig, type AppConfig } from "../../apps/api/src/config.js";

let app: FastifyInstance;
let ctx: AppContext;
let dir: string;
let cookie: string;
let csrf: string;

function testConfig(dataDir: string): AppConfig {
  return {
    ...loadConfig(),
    nodeEnv: "test",
    dataDir,
    dbPath: join(dataDir, "cancel-contract.db"),
    staticDir: null,
    cookieSecure: false,
    setupToken: null,
    logLevel: "silent",
  };
}

function parseNdjson(payload: string): Array<Record<string, unknown>> {
  return payload.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

function cancel(taskId: string) {
  return app.inject({
    method: "POST",
    url: `/api/search/tasks/${taskId}/cancel`,
    cookies: { sh_session: cookie },
    headers: { "x-csrf-token": csrf },
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "search-hub-cancel-contract-"));
  ctx = createContext(testConfig(dir));
  app = await buildApp(ctx);
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: {
      email: "admin@example.com",
      password: "A-very-long-password-1",
      name: "Admin",
      setupToken: ctx.setupToken.value!,
    },
  });
  cookie = setup.cookies.find((item) => item.name === "sh_session")!.value;
  csrf = setup.json().csrfToken as string;
  const provider = await app.inject({
    method: "POST",
    url: "/api/admin/providers",
    cookies: { sh_session: cookie },
    headers: { "x-csrf-token": csrf },
    payload: {
      name: "cancel-mock",
      type: "mock",
      enabled: true,
      config: { resultCount: 2, latencyMs: 400, namespace: "cancel-contract" },
    },
  });
  expect(provider.statusCode, provider.body).toBe(200);
  const settings = await app.inject({
    method: "PUT",
    url: "/api/admin/settings",
    cookies: { sh_session: cookie },
    headers: { "x-csrf-token": csrf },
    payload: { cache: { enabled: true, ttlSeconds: 3600 } },
  });
  expect(settings.statusCode, settings.body).toBe(200);
});

afterAll(async () => {
  await app.close();
  ctx.closeDb();
  rmSync(dir, { recursive: true, force: true });
});

describe("search cancellation HTTP contract", () => {
  it("returns 409 when cancelling a streamed task after its terminal event", async () => {
    const streamed = await app.inject({
      method: "POST",
      url: "/api/search/stream",
      cookies: { sh_session: cookie },
      headers: { "x-csrf-token": csrf },
      payload: {
        query: "terminal cancel",
        mode: "basic",
        limit: 3,
        stream: "ndjson",
        skipCache: true,
      },
    });

    expect(streamed.statusCode, streamed.body).toBe(200);
    const events = parseNdjson(streamed.payload);
    expect(events.at(-1)).toMatchObject({ type: "done", final: true, status: "completed" });
    const taskId = events[0]?.["taskId"];
    expect(taskId).toBeTypeOf("string");

    const response = await cancel(String(taskId));
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json()).toMatchObject({ ok: false, taskId, status: "completed" });
  });

  it("makes duplicate in-flight cancellation idempotent and returns 409 after cancellation settles", async () => {
    const query = "in-flight duplicate cancel";
    const running = ctx.search.execute(
      { query, mode: "basic", limit: 3, skipCache: true },
      { actor: "admin:admin@example.com" },
    );

    let taskId = "";
    await vi.waitFor(() => {
      const row = ctx.sqlite
        .prepare("SELECT id FROM search_tasks WHERE query = ? AND status = 'running' ORDER BY created_at DESC LIMIT 1")
        .get(query) as { id: string } | undefined;
      expect(row).toBeDefined();
      taskId = row!.id;
    }, { timeout: 2_000, interval: 10 });

    const controllers = (ctx.search as unknown as { controllers: Map<string, AbortController> }).controllers;
    const controller = controllers.get(taskId);
    expect(controller).toBeDefined();
    const abort = vi.spyOn(controller!, "abort");

    const first = ctx.search.cancelDetailed(taskId, "admin:admin@example.com");
    const second = ctx.search.cancelDetailed(taskId, "admin:admin@example.com");
    expect(first).toEqual({ ok: true, status: "cancelling" });
    expect(second).toEqual({ ok: true, status: "cancelling" });
    expect(abort).toHaveBeenCalledTimes(1);

    const response = await running;
    expect(response.status).toBe("cancelled");

    const terminalCancel = await cancel(taskId);
    expect(terminalCancel.statusCode, terminalCancel.body).toBe(409);
    expect(terminalCancel.json()).toMatchObject({ ok: false, taskId, status: "cancelled" });
    const cacheRows = ctx.sqlite.prepare("SELECT COUNT(*) AS count FROM search_cache").get() as { count: number };
    expect(cacheRows.count).toBe(0);
  });
});
