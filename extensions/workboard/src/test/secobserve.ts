import { readFileSync } from "node:fs";
import type { SecObserveProduct } from "../secobserve.js";

export function secObserveFixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`./secobserve/${name}`, import.meta.url), "utf8"));
}

export const VOICE_DIARY_PRODUCT: SecObserveProduct = {
  id: 1,
  name: "voice-diary",
  gate: "failed",
  branch: "main",
  counts: { critical: 0, high: 11, medium: 32, low: 2287, none: 0, unknown: 0 },
};

/** A fetch that answers SecObserve API paths from a route table and records each request. */
export function fakeSecObserveFetch(routes: Record<string, unknown>) {
  const requests: Array<{ url: URL; authorization: string | null }> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
    const body = routes[url.pathname];
    return body === undefined
      ? new Response("not found", { status: 404 })
      : new Response(JSON.stringify(body), { status: 200 });
  };
  return { fetch, requests };
}
