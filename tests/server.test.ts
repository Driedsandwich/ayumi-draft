import { afterEach, describe, it, expect, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { handler, rateTicket, ipTicket } from "../server/http";
import { createProvider } from "../server/providers";
const servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  );
});
async function serve() {
  vi.stubEnv("AI_PROVIDER", "mock");
  const s = createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
}
const destination = "https://synthetic-test.example";
function configurePaidProvider() {
  vi.stubEnv("AI_PROVIDER", "openai");
  vi.stubEnv("AI_BASE_URL", `${destination}/v1`);
  vi.stubEnv("AI_MODEL", "configured-model");
  vi.stubEnv("AI_API_KEY", "x");
  vi.stubEnv("RATE_LIMIT_SECRET", randomBytes(32).toString("hex"));
}
describe("回数制限", () => {
  it("署名cookieで上限", () => {
    let cookie = "";
    for (let i = 0; i < 2; i++) {
      const r = rateTicket(cookie, "secret", 2, 1000);
      expect(r.allowed).toBe(true);
      cookie = r.cookie;
    }
    expect(rateTicket(cookie, "secret", 2, 1000).allowed).toBe(false);
    expect(rateTicket(cookie, "secret", 2, 61000).allowed).toBe(true);
  });
  it("偽造を検出", () =>
    expect(rateTicket("ayumi_rate=0.900.bad", "secret", 2, 1000).allowed).toBe(
      true,
    ));
  it("IPの窓", () => {
    expect(ipTicket("test-one", 1, 1000)).toBe(true);
    expect(ipTicket("test-one", 1, 1000)).toBe(false);
    expect(ipTicket("test-one", 1, 601000)).toBe(true);
  });
});
describe("HTTP", () => {
  it("設定だけ取得しno-store", async () => {
    const r = await fetch(await serve());
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect((await r.json()).provider).toBe("mock");
  });
  it("未知の入力でもAPIから下書き", async () => {
    const base = await serve();
    const r = await fetch(base, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "extract",
        text: "2021年から現在まで、受診していない。",
      }),
    });
    expect(r.status).toBe(200);
    const v = await r.json();
    expect(v.calls).toBe(0);
    expect(v.data.events[0].start.value).toBe("2021年");
  });
  it("他サイトのOriginを拒否", async () => {
    const r = await fetch(await serve(), {
      method: "POST",
      headers: {
        Origin: "https://wrong.example",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(r.status).toBe(403);
  });
  it("不正JSON", async () => {
    const r = await fetch(await serve(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad",
    });
    expect(r.status).toBe(400);
  });
  it("過大な本文", async () => {
    const r = await fetch(await serve(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "extract", text: "あ".repeat(30000) }),
    });
    expect(r.status).toBe(400);
  });
  it("不正メソッド", async () =>
    expect((await fetch(await serve(), { method: "PUT" })).status).toBe(405));
  it("有料AIで制限用秘密がないなら閉じる", async () => {
    const base = await serve();
    vi.stubEnv("AI_PROVIDER", "openai");
    vi.stubEnv("RATE_LIMIT_SECRET", "");
    const r = await fetch(base, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "extract", text: "経過" }),
    });
    expect(r.status).toBe(503);
  });
  it("本人が確認した送り先に一致するときだけAIへ渡す", async () => {
    const base = await serve();
    configurePaidProvider();
    const request = fetch;
    const upstream = vi.fn(async () => new Response("", { status: 503 }));
    vi.stubGlobal("fetch", upstream);
    const r = await request(base, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Ayumi-Destination": "https://previous-test.example",
      },
      body: JSON.stringify({ kind: "extract", text: "合成例" }),
    });
    expect(r.status).toBe(409);
    expect(upstream).not.toHaveBeenCalled();
  });
  it("同じ窓の有料AI呼び出しには再検査も含めた合計上限がある", async () => {
    const base = await serve();
    configurePaidProvider();
    vi.stubEnv("AI_CALL_RATE_MAX", "2");
    const start = 60_001_000;
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    const request = fetch;
    const text = "合成例";
    const item = { value: null, quote: "" };
    const row = {
      sourceQuote: text,
      start: item,
      end: item,
      care: item,
      hospital: item,
      daily: item,
      work: item,
      treatment: item,
    };
    const upstream = vi
      .fn(async () =>
        Response.json({
          choices: [
            { message: { content: JSON.stringify({ events: [row] }) } },
          ],
        }),
      )
      .mockImplementationOnce(async () => new Response("{}"));
    vi.stubGlobal("fetch", upstream);
    const submit = (cookie = "") =>
      request(base, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Ayumi-Destination": destination,
          Cookie: cookie,
        },
        body: JSON.stringify({ kind: "extract", text }),
      });
    const first = await submit();
    expect(first.status).toBe(200);
    expect((await first.json()).calls).toBe(2);
    const cookie = first.headers.get("set-cookie")!.split(";")[0];
    const second = await submit(cookie);
    expect(second.status).toBe(429);
    expect(Number(second.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(upstream).toHaveBeenCalledTimes(2);
    now.mockReturnValue(start + 600_000);
    expect((await submit(cookie)).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(3);
  });
  it.each([
    ["既定", undefined, 80],
    ["設定値", "3", 3],
  ] as const)(
    "Cookieを使わない利用者にも有料AIの%sの合計上限を適用する",
    async (_label, maximum, count) => {
      const base = await serve();
      configurePaidProvider();
      vi.stubEnv("VERCEL", "1");
      vi.stubEnv("AI_CALL_RATE_MAX", maximum);
      vi.stubEnv("IP_RATE_MAX", "600");
      const start = 120_001_000 + count * 600_000;
      const now = vi.spyOn(Date, "now").mockReturnValue(start);
      const text = "試験用の経過";
      const blank = { value: null, quote: "" };
      const events = [
        {
          sourceQuote: text,
          start: blank,
          end: blank,
          care: blank,
          hospital: blank,
          daily: blank,
          work: blank,
          treatment: blank,
        },
      ];
      const upstream = vi.fn(async () =>
        Response.json({
          choices: [{ message: { content: JSON.stringify({ events }) } }],
        }),
      );
      const localFetch = globalThis.fetch;
      vi.stubGlobal("fetch", upstream);
      const submit = async (client: string) => {
        const response = await localFetch(base, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Ayumi-Destination": destination,
            "X-Forwarded-For": client,
          },
          body: JSON.stringify({ kind: "extract", text }),
        });
        return {
          status: response.status,
          retry: response.headers.get("retry-after") ?? undefined,
        };
      };
      for (let i = 0; i < count; i++)
        expect((await submit(i % 2 ? "192.0.2.1" : "192.0.2.2")).status).toBe(
          200,
        );
      expect(await submit("192.0.2.2")).toEqual({ status: 429, retry: "599" });
      expect(upstream).toHaveBeenCalledTimes(count);
      now.mockReturnValue(start + 599_000);
      expect((await submit("192.0.2.2")).status).toBe(200);
      expect(upstream).toHaveBeenCalledTimes(count + 1);
    },
  );
});
describe("OpenAI互換provider", () => {
  const env = {
    AI_PROVIDER: "openai",
    AI_BASE_URL: "https://ai.example/v1",
    AI_MODEL: "configured-model",
    AI_API_KEY: "test-placeholder",
  };
  it("JSON形・接続先・認証", async () => {
    const fn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"events":[]}' } }],
          }),
        ),
    ) as unknown as typeof fetch;
    const p = createProvider(env, fn);
    await p.complete({ kind: "extract", text: "合成文" }, false);
    const call = vi.mocked(fn).mock.calls[0];
    expect(call[0]).toBe("https://ai.example/v1/chat/completions");
    const body = JSON.parse(call[1]?.body as string);
    expect(body.response_format.type).toBe("json_object");
    expect(body.messages[1].content).toContain("合成文");
  });
  it("HTTP不成功の本文を露出しない", async () => {
    const p = createProvider(
      env,
      async () => new Response("private data", { status: 500 }),
    );
    await expect(
      p.complete({ kind: "extract", text: "合成文" }, false),
    ).rejects.not.toThrow("private data");
  });
  it("不正JSONは再検査に渡す", async () => {
    const p = createProvider(env, async () => new Response("bad"));
    expect(
      await p.complete({ kind: "extract", text: "合成文" }, false),
    ).toBeNull();
  });
  it("http接続先を拒否", () =>
    expect(() =>
      createProvider({ ...env, AI_BASE_URL: "http://ai.example" }),
    ).toThrow());
  it("鍵がない本番はmockに黙って変えない", () =>
    expect(() => createProvider({ ...env, AI_API_KEY: "" })).toThrow());
});

it("出力上限で中断した応答は完全なJSONでも使わない", async () => {
  const op = { kind: "extract", text: "合成文" } as const;
  const read = (reason: string | null) =>
    createProvider(
      {
        AI_PROVIDER: "openai",
        AI_BASE_URL: "https://ai.example/v1",
        AI_MODEL: "configured-model",
        AI_API_KEY: "test-placeholder",
      },
      async () =>
        Response.json({
          choices: [
            {
              finish_reason: reason,
              message: { content: '{"events":[]}' },
            },
          ],
        }),
    ).complete(op, false);
  await expect(read("length")).resolves.toBeNull();
  await expect(read("content_filter")).resolves.toBeNull();
  await expect(read(null)).resolves.toEqual({ events: [] });
});
