// oxlint-disable-next-line effecttsgo/node-builtin-import -- Local HTTP proxy and loopback test fixtures use Node's server directly.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { afterAll, beforeAll, describe, expect, vi } from "vite-plus/test";

import { makeEnvProxyFetch, resolveEnvProxyOptions } from "./envProxyFetch.ts";

describe("resolveEnvProxyOptions", () => {
  it("returns undefined when no valid HTTP/HTTPS proxy URL is configured", () => {
    expect(resolveEnvProxyOptions({})).toBeUndefined();
    expect(resolveEnvProxyOptions({ HTTP_PROXY: "   " })).toBeUndefined();
    expect(resolveEnvProxyOptions({ HTTP_PROXY: "not-a-url" })).toBeUndefined();
    expect(resolveEnvProxyOptions({ HTTPS_PROXY: "socks5://127.0.0.1:7897" })).toBeUndefined();
  });

  it("merges loopback bypasses and preserves explicit NO_PROXY semantics", () => {
    expect(
      resolveEnvProxyOptions({
        HTTP_PROXY: "http://127.0.0.1:7897",
        HTTPS_PROXY: "http://127.0.0.1:7897",
      }),
    ).toEqual({
      httpProxy: "http://127.0.0.1:7897",
      httpsProxy: "http://127.0.0.1:7897",
      noProxy: "127.0.0.1,localhost,::1",
    });

    expect(
      resolveEnvProxyOptions({
        http_proxy: "socks5://127.0.0.1:1080",
        HTTP_PROXY: "http://127.0.0.1:7897",
        HTTPS_PROXY: "http://127.0.0.1:7897",
        NO_PROXY: "internal.local,LOCALHOST",
      }),
    ).toEqual({
      httpProxy: "",
      httpsProxy: "http://127.0.0.1:7897",
      noProxy: "internal.local,LOCALHOST,127.0.0.1,::1",
    });

    expect(
      resolveEnvProxyOptions({
        HTTPS_PROXY: "http://127.0.0.1:7897",
        no_proxy: "*",
      }),
    ).toEqual({
      httpProxy: "",
      httpsProxy: "http://127.0.0.1:7897",
      noProxy: "*",
    });
  });
});

describe("makeEnvProxyFetch", () => {
  const proxiedUrls: string[] = [];
  let proxyUrl = "";
  let loopbackUrl = "";

  const proxyServer = NodeHttp.createServer((request, response) => {
    proxiedUrls.push(request.url ?? "");
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          via: "proxy",
          contentType: request.headers["content-type"] ?? "",
          authorization: request.headers.authorization ?? "",
          hasFile: body.includes("dictation.wav"),
          hasModel: body.includes("gpt-transcribe"),
        }),
      );
    });
  });

  const loopbackServer = NodeHttp.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ via: "direct" }));
  });

  beforeAll(async () => {
    await Promise.all([
      new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve)),
      new Promise<void>((resolve) => loopbackServer.listen(0, "127.0.0.1", resolve)),
    ]);
    proxyUrl = `http://127.0.0.1:${(proxyServer.address() as NodeNet.AddressInfo).port}`;
    loopbackUrl = `http://127.0.0.1:${(loopbackServer.address() as NodeNet.AddressInfo).port}/health`;
  });

  afterAll(async () => {
    await Promise.all([
      new Promise<void>((resolve) => proxyServer.close(() => resolve())),
      new Promise<void>((resolve) => loopbackServer.close(() => resolve())),
    ]);
  });

  it.effect(
    "routes proxied FormData requests through EnvHttpProxyAgent while bypassing loopback",
    () =>
      Effect.gen(function* () {
        proxiedUrls.length = 0;
        const withProxyFetch = yield* makeEnvProxyFetch;
        const http = yield* HttpClient.HttpClient;
        const form = new FormData();
        form.set("model", "gpt-transcribe");
        form.set(
          "file",
          new Blob([new Uint8Array([82, 73, 70, 70])], { type: "audio/wav" }),
          "dictation.wav",
        );

        const proxied = yield* http
          .execute(
            HttpClientRequest.post("http://speech.invalid/v1/audio/transcriptions").pipe(
              HttpClientRequest.setHeader("authorization", "Bearer test-key"),
              HttpClientRequest.bodyFormData(form),
            ),
          )
          .pipe(
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
            withProxyFetch,
            Effect.flatMap(
              HttpClientResponse.schemaBodyJson(
                Schema.Struct({
                  via: Schema.String,
                  contentType: Schema.String,
                  authorization: Schema.String,
                  hasFile: Schema.Boolean,
                  hasModel: Schema.Boolean,
                }),
              ),
            ),
          );

        expect(proxied.via).toBe("proxy");
        expect(proxied.contentType).toContain("multipart/form-data; boundary=");
        expect(proxied.authorization).toBe("Bearer test-key");
        expect(proxied.hasFile).toBe(true);
        expect(proxied.hasModel).toBe(true);
        expect(proxiedUrls).toEqual(["http://speech.invalid/v1/audio/transcriptions"]);

        const direct = yield* http
          .execute(HttpClientRequest.get(loopbackUrl))
          .pipe(
            withProxyFetch,
            Effect.flatMap(
              HttpClientResponse.schemaBodyJson(Schema.Struct({ via: Schema.String })),
            ),
          );
        expect(direct).toEqual({ via: "direct" });
        expect(proxiedUrls).toHaveLength(1);
      }).pipe(
        Effect.scoped,
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(HostProcess.Environment, { HTTP_PROXY: proxyUrl }),
      ),
  );

  it.effect("keeps explicit FetchHttpClient.Fetch overrides even when a proxy is set", () =>
    Effect.gen(function* () {
      const withProxyFetch = yield* makeEnvProxyFetch;
      const http = yield* HttpClient.HttpClient;
      const stub = vi.fn<typeof fetch>(async () => Response.json({ via: "stub" }));
      const body = yield* http
        .execute(HttpClientRequest.get("http://speech.invalid/test"))
        .pipe(
          withProxyFetch,
          Effect.provideService(FetchHttpClient.Fetch, stub),
          Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ via: Schema.String }))),
        );
      expect(body).toEqual({ via: "stub" });
      expect(stub).toHaveBeenCalledTimes(1);
    }).pipe(
      Effect.scoped,
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(HostProcess.Environment, { HTTP_PROXY: proxyUrl }),
    ),
  );
});
