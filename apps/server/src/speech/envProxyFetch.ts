import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as Undici from "undici";

import { loadUndici, makeHttp1Dispatcher } from "../outboundHttp.ts";

const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1"] as const;

const validHttpProxyUrl = (raw: string | undefined): string | undefined => {
  const value = raw?.trim();
  if (!value) return undefined;
  try {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
};

const withLoopbackNoProxy = (raw: string | undefined): string => {
  const entries = (raw ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.includes("*")) return entries.join(",");
  const seen = new Set(entries.map((entry) => entry.toLowerCase()));
  for (const host of LOOPBACK_NO_PROXY) {
    if (!seen.has(host)) entries.push(host);
  }
  return entries.join(",");
};

export function resolveEnvProxyOptions(
  env: NodeJS.ProcessEnv,
): Undici.EnvHttpProxyAgent.Options | undefined {
  const httpProxy = validHttpProxyUrl(env.http_proxy?.trim() || env.HTTP_PROXY);
  const httpsProxy = validHttpProxyUrl(env.https_proxy?.trim() || env.HTTPS_PROXY);
  if (httpProxy === undefined && httpsProxy === undefined) return undefined;
  return {
    // Explicit empty strings prevent EnvHttpProxyAgent from reading process.env directly.
    httpProxy: httpProxy ?? "",
    httpsProxy: httpsProxy ?? "",
    noProxy: withLoopbackNoProxy(env.no_proxy?.trim() || env.NO_PROXY),
  };
}

const createUndiciProxyFetch = (proxy: Undici.EnvHttpProxyAgent.Options) => {
  const undici = loadUndici();
  const dispatcher = makeHttp1Dispatcher(undici, {}, proxy);
  // Built-in fetch rejects dispatchers from npm undici, and npm undici rejects global FormData.
  const proxyFetch = (async (input, init) => {
    const requestInit: Record<string, unknown> = { ...init, dispatcher };
    if (
      typeof FormData !== "undefined" &&
      init?.body instanceof FormData &&
      !(init.body instanceof undici.FormData)
    ) {
      const encoded = new Response(init.body);
      const headers = new Headers(init.headers);
      const contentType = encoded.headers.get("content-type");
      if (contentType) headers.set("content-type", contentType);
      requestInit.headers = headers;
      requestInit.body = new Uint8Array(await encoded.arrayBuffer());
    }
    return undici.fetch(input as Undici.RequestInfo, requestInit as Undici.RequestInit);
  }) as typeof globalThis.fetch;
  return { dispatcher, fetch: proxyFetch };
};

export const makeEnvProxyFetch = Effect.gen(function* () {
  let cached:
    | {
        readonly key: string;
        readonly dispatcher: Undici.Dispatcher;
        readonly fetch: typeof globalThis.fetch;
      }
    | undefined;
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => cached?.dispatcher.destroy() ?? Promise.resolve()),
  );
  const resolve = (env: NodeJS.ProcessEnv): typeof globalThis.fetch | undefined => {
    const proxy = resolveEnvProxyOptions(env);
    if (proxy === undefined) return undefined;
    const key = JSON.stringify(proxy);
    if (cached?.key === key) return cached.fetch;
    if (cached) void cached.dispatcher.close();
    const next = createUndiciProxyFetch(proxy);
    cached = { key, ...next };
    return next.fetch;
  };
  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      const current = yield* FetchHttpClient.Fetch;
      // Preserve explicit Fetch overrides (such as tests) even when proxy env vars are set.
      if (current !== globalThis.fetch) return yield* effect;
      const proxyFetch = resolve(yield* HostProcess.Environment);
      return proxyFetch
        ? yield* effect.pipe(Effect.provideService(FetchHttpClient.Fetch, proxyFetch))
        : yield* effect;
    });
});
