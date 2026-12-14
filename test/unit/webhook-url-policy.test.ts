import { createServer } from "node:http";
import { BlockList } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isPublicAddress,
  isPublicHostname,
  publicOnlyFetch,
  webhookUrlProblem,
} from "../../src/webhooks/url-policy.js";

describe("isPublicAddress", () => {
  it.each([
    "127.0.0.1",
    "127.255.255.255",
    "0.0.0.0",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "192.0.0.1",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fd12::1",
    "fe80::1",
    "fec0::1",
    "ff02::1",
    "100::1",
    "2001:db8::1",
    "::ffff:10.0.0.1",
    "::ffff:7f00:1",
    "64:ff9b::a00:1",
  ])("refuses %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(["8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "::ffff:8.8.8.8"])(
    "allows %s",
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    },
  );

  it("refuses anything that is not an address", () => {
    expect(isPublicAddress("pm.example.com")).toBe(false);
    expect(isPublicAddress("")).toBe(false);
  });
});

describe("isPublicHostname", () => {
  it.each([
    "localhost",
    "localhost.",
    "db",
    "api.localhost",
    "printer.local",
    "db.internal",
    "nas.home.arpa",
    "1.0.0.10.in-addr.arpa",
    "127.0.0.1",
    "[::1]",
    "[::ffff:7f00:1]",
  ])("refuses %s", (hostname) => {
    expect(isPublicHostname(hostname)).toBe(false);
  });

  it.each(["pm.example.com", "pm.example.com.", "x.example", "8.8.8.8", "[2606:4700::1111]"])(
    "allows %s",
    (hostname) => {
      expect(isPublicHostname(hostname)).toBe(true);
    },
  );
});

describe("webhookUrlProblem", () => {
  const dev = { httpsOnly: false };
  const prod = { httpsOnly: true };

  it("accepts https to a public host everywhere and http only outside production", () => {
    expect(webhookUrlProblem("https://pm.example.com/hooks", prod)).toBeNull();
    expect(webhookUrlProblem("http://pm.example.com/hooks", dev)).toBeNull();
    expect(webhookUrlProblem("http://pm.example.com/hooks", prod)).toBe("url must use https");
    expect(webhookUrlProblem("ftp://pm.example.com/", dev)).toBe("url must use https");
    expect(webhookUrlProblem("not a url", dev)).toBe("url must be an absolute http(s) URL");
  });

  it("refuses credentials in the URL", () => {
    expect(webhookUrlProblem("https://user:pw@pm.example.com/", prod)).toBe(
      "url must not include credentials",
    );
    expect(webhookUrlProblem("https://user@pm.example.com/", prod)).toBe(
      "url must not include credentials",
    );
  });

  it.each([
    "https://169.254.169.254/latest/meta-data/",
    "https://127.0.0.1:5432/",
    "https://localhost/",
    "https://[::1]/",
    "https://db:5432/",
    "https://db.internal/",
    "https://user.local/",
    "http://2130706433/",
    "http://0x7f.1/",
    "http://017700000001/",
    "https://[::ffff:127.0.0.1]/",
    "https://10.0.0.1/",
  ])("refuses the non-public host in %s in every environment", (url) => {
    const problem = "url host must be a public hostname or address";
    expect(webhookUrlProblem(url, dev)).toBe(problem);
    expect(webhookUrlProblem(url.replace(/^http:/, "https:"), prod)).toBe(problem);
  });
});

describe("publicOnlyFetch", () => {
  const response = new Response(null, { status: 204 });
  const fetchSpy = vi.fn(async () => response);
  const lookup = vi.fn(async (_hostname: string) => [{ address: "93.184.216.34" }]);

  afterEach(() => {
    vi.unstubAllGlobals();
    fetchSpy.mockClear();
    lookup.mockReset();
    lookup.mockResolvedValue([{ address: "93.184.216.34" }]);
  });

  it("pins the validated DNS answer and disables redirects", async () => {
    vi.stubGlobal("fetch", fetchSpy);
    lookup
      .mockResolvedValueOnce([{ address: "93.184.216.34" }])
      .mockResolvedValueOnce([{ address: "10.0.0.5" }]);
    await publicOnlyFetch(lookup)("https://pm.example.com/hooks");
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://pm.example.com/hooks",
      expect.objectContaining({ dispatcher: expect.anything(), redirect: "manual" }),
    );
  });

  it("connects to the validated answer without resolving the host again", async () => {
    const check = BlockList.prototype.check;
    const allowed = vi.spyOn(BlockList.prototype, "check").mockImplementation(function (
      this: BlockList,
      address,
      family,
    ) {
      return address === "127.0.0.1" ? false : check.call(this, address, family);
    });
    const server = createServer((_req, res) => res.writeHead(204).end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const rebind = vi
        .fn()
        .mockResolvedValueOnce([{ address: "127.0.0.1" }])
        .mockResolvedValueOnce([{ address: "10.0.0.5" }]);
      const res = await publicOnlyFetch(rebind)(`http://rebind.example:${port}/hook`);
      expect(res.status).toBe(204);
      expect(rebind).toHaveBeenCalledTimes(1);
    } finally {
      allowed.mockRestore();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it("aborts a pending DNS lookup using the request signal", async () => {
    const controller = new AbortController();
    const pendingLookup = vi.fn(() => new Promise<ReadonlyArray<{ address: string }>>(() => {}));
    const request = new Request("https://pm.example.com/hooks", { signal: controller.signal });
    const result = publicOnlyFetch(pendingLookup)(request);
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
  });

  it("resolves the host, then fetches the original URL when every address is public", async () => {
    vi.stubGlobal("fetch", fetchSpy);
    lookup.mockResolvedValueOnce([{ address: "93.184.216.34" }, { address: "2606:2800::1" }]);
    const init = { method: "POST", body: "{}" };
    const res = await publicOnlyFetch(lookup)("https://pm.example.com/hooks", init);
    expect(res).toBe(response);
    expect(lookup).toHaveBeenCalledWith("pm.example.com");
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://pm.example.com/hooks",
      expect.objectContaining({ ...init, dispatcher: expect.anything(), redirect: "manual" }),
    );
  });

  it("refuses a public name that resolves to any non-public address", async () => {
    vi.stubGlobal("fetch", fetchSpy);
    lookup.mockResolvedValueOnce([{ address: "93.184.216.34" }, { address: "10.0.0.5" }]);
    await expect(publicOnlyFetch(lookup)("https://pm.example.com/hooks")).rejects.toThrow(
      "endpoint host pm.example.com resolves to a non-public address",
    );
    lookup.mockResolvedValueOnce([]);
    await expect(publicOnlyFetch(lookup)("https://pm.example.com/hooks")).rejects.toThrow(
      "resolves to a non-public address",
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses a non-public literal host without a lookup, and accepts a public one", async () => {
    vi.stubGlobal("fetch", fetchSpy);
    await expect(publicOnlyFetch(lookup)("http://169.254.169.254/latest")).rejects.toThrow(
      "endpoint host 169.254.169.254 is not a public hostname or address",
    );
    await expect(publicOnlyFetch(lookup)(new Request("https://localhost/x"))).rejects.toThrow(
      "not a public hostname",
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    await publicOnlyFetch(lookup)("https://8.8.8.8/hook");
    expect(lookup).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("propagates a lookup failure as the fetch error", async () => {
    vi.stubGlobal("fetch", fetchSpy);
    lookup.mockRejectedValueOnce(new Error("getaddrinfo ENOTFOUND pm.example.com"));
    await expect(publicOnlyFetch(lookup)("https://pm.example.com/hooks")).rejects.toThrow(
      "ENOTFOUND",
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
