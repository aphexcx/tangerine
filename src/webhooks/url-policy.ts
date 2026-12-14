import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { Agent } from "undici";

const nonPublic = new BlockList();
const V4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];
const V6: ReadonlyArray<readonly [string, number]> = [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
];
for (const [addr, prefix] of V4) nonPublic.addSubnet(addr, prefix, "ipv4");
for (const [addr, prefix] of V6) nonPublic.addSubnet(addr, prefix, "ipv6");

/** Names that resolve to local infrastructure regardless of DNS. */
const BLOCKED_NAME_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".arpa"];

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return !nonPublic.check(address, family === 4 ? "ipv4" : "ipv6");
}

function ipLiteral(hostname: string): string | null {
  const bare =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  return isIP(bare) === 0 ? null : bare;
}

/**
 * True when `hostname` (as `URL.hostname` reports it, so lowercased and with numeric forms such
 * as `2130706433` already normalized to dotted IPv4) may be contacted. Single-label names such
 * as `db` or `localhost` are never public DNS names.
 */
export function isPublicHostname(hostname: string): boolean {
  const literal = ipLiteral(hostname);
  if (literal !== null) return isPublicAddress(literal);
  const name = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  if (!name.includes(".")) return false;
  return !BLOCKED_NAME_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

export function webhookUrlProblem(raw: string, opts: { httpsOnly: boolean }): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "url must be an absolute http(s) URL";
  }
  if (url.protocol !== "https:" && (opts.httpsOnly || url.protocol !== "http:")) {
    return "url must use https";
  }
  if (url.username !== "" || url.password !== "") return "url must not include credentials";
  if (!isPublicHostname(url.hostname)) return "url host must be a public hostname or address";
  return null;
}

export type Lookup = (hostname: string) => Promise<ReadonlyArray<{ address: string }>>;

const defaultLookup: Lookup = (hostname) => dnsLookup(hostname, { all: true });

export function publicOnlyFetch(lookup: Lookup = defaultLookup): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!isPublicHostname(url.hostname)) {
      throw new Error(`endpoint host ${url.hostname} is not a public hostname or address`);
    }
    let dispatcher: Agent;
    if (ipLiteral(url.hostname) === null) {
      const signal =
        init?.signal === undefined && input instanceof Request ? input.signal : init?.signal;
      signal?.throwIfAborted();
      let abort: (() => void) | undefined;
      const aborted = new Promise<never>((_, reject) => {
        if (signal) {
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
        }
      });
      let addresses: Awaited<ReturnType<Lookup>>;
      try {
        addresses = await Promise.race([lookup(url.hostname), aborted]);
      } finally {
        if (abort) signal?.removeEventListener("abort", abort);
      }
      if (addresses.length === 0 || addresses.some((a) => !isPublicAddress(a.address))) {
        throw new Error(`endpoint host ${url.hostname} resolves to a non-public address`);
      }
      const address = addresses[0]?.address;
      if (!address) throw new Error(`endpoint host ${url.hostname} has no address`);
      const family = isIP(address) as 4 | 6;
      dispatcher = new Agent({
        connect: {
          lookup: (_hostname, options, callback) => {
            if (options.all) callback(null, [{ address, family }]);
            else callback(null, address, family);
          },
        },
      });
    } else {
      dispatcher = new Agent();
    }
    try {
      return await fetch(input, {
        ...init,
        redirect: "manual",
        dispatcher: dispatcher as unknown as NonNullable<RequestInit["dispatcher"]>,
      });
    } finally {
      void dispatcher.close();
    }
  };
}
