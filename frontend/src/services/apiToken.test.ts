import { afterEach, describe, expect, it, vi } from "vitest";
import { captureApiTokenFromUrl, getApiToken, listenForApiTokenLink } from "./apiToken";
import { apiFetch } from "./httpClient";

afterEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

describe("captureApiTokenFromUrl", () => {
  it("keeps the token from the start.sh link and takes it out of the address bar", () => {
    window.history.replaceState(null, "", "/missions?x=1#token=abc123");
    captureApiTokenFromUrl();
    expect(getApiToken()).toBe("abc123");
    expect(window.location.hash).toBe("");
    expect(window.location.pathname + window.location.search).toBe("/missions?x=1");
  });

  it("leaves a saved token alone when the address has none", () => {
    localStorage.setItem("8rack.apiToken", "saved");
    captureApiTokenFromUrl();
    expect(getApiToken()).toBe("saved");
  });
});

describe("listenForApiTokenLink", () => {
  it("takes a token from a link opened while 8Rack is already showing, and reloads", () => {
    const reload = vi.fn();
    const stop = listenForApiTokenLink(reload);
    window.history.replaceState(null, "", "/#token=fresh");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    stop();
    expect(getApiToken()).toBe("fresh");
    expect(reload).toHaveBeenCalledOnce();
  });

  it("ignores other hash changes", () => {
    const reload = vi.fn();
    const stop = listenForApiTokenLink(reload);
    window.history.replaceState(null, "", "/#section");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    stop();
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("apiFetch", () => {
  it("sends the saved token on every request, keeping the caller's headers", async () => {
    localStorage.setItem("8rack.apiToken", "saved");
    const fetchMock = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);

    await apiFetch("/api/missions", { method: "POST", headers: { "Content-Type": "application/json" } });

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const headers = new Headers(init.headers);
    expect(headers.get("X-8Rack-Token")).toBe("saved");
    expect(headers.get("Content-Type")).toBe("application/json");
  });
});
