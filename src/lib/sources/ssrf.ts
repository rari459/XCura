import dns from "node:dns/promises";
import https from "node:https";
import net from "node:net";

export interface DnsAddressRecord {
  address: string;
  family: 4 | 6;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsAddressRecord[]>;

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export class SsrfBlockedError extends Error {
  public readonly reasonCode: string;
  public readonly targetUrl: string;

  constructor(reasonCode: string, targetUrl: string, message: string) {
    super(message);
    this.name = "SsrfBlockedError";
    this.reasonCode = reasonCode;
    this.targetUrl = targetUrl;
  }
}

export interface SafeFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  dnsLookup?: DnsLookupFn;
  fetchImpl?: FetchLike;
  headers?: Record<string, string>;
  onBeforeRequest?: (url: URL, redirectCount: number) => void;
}

export interface SafeFetchResult {
  finalUrl: string;
  status: number;
  contentType: string;
  bodyText: string;
  byteLength: number;
  resolvedIps: string[];
  redirectCount: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 512 * 1024; // 512 KiB
const DEFAULT_MAX_REDIRECTS = 5;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
]);

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function inIpv4Cidr(ipNum: number, baseIp: string, prefixLen: number): boolean {
  const baseNum = ipv4ToUint32(baseIp);
  if (baseNum === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipNum & mask) === (baseNum & mask);
}

/**
 * Expands a valid IPv6 address (including compressed `::` and dotted IPv4 tail)
 * into 8 16-bit integer groups.
 */
function expandIpv6(rawIp: string): number[] | null {
  let ip = rawIp.toLowerCase();
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }

  // Handle embedded dotted IPv4 tail (e.g. ::ffff:127.0.0.1)
  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const ipv4Tail = ip.slice(lastColon + 1);
    const v4 = ipv4ToUint32(ipv4Tail);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = ip.split("::");
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(":").filter((s) => s.length > 0) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter((s) => s.length > 0) : [];

  const totalExplicit = left.length + right.length;
  if (halves.length === 1 && totalExplicit !== 8) return null;
  if (halves.length === 2 && totalExplicit > 7) return null;

  const missingZeros = 8 - totalExplicit;
  const full = [...left, ...Array<string>(missingZeros).fill("0"), ...right];
  if (full.length !== 8) return null;

  const groups: number[] = [];
  for (const hex of full) {
    if (!/^[0-9a-f]{1,4}$/.test(hex)) return null;
    groups.push(parseInt(hex, 16));
  }
  return groups;
}

/**
 * Returns true if the IP address is private, loopback, link-local, CGNAT, multicast,
 * documentation, benchmarking, or otherwise non-publicly-routable.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, "");
  const ipVersion = net.isIP(cleaned);

  if (ipVersion === 4) {
    const num = ipv4ToUint32(cleaned);
    if (num === null) return true;
    return (
      inIpv4Cidr(num, "0.0.0.0", 8) || // Current network
      inIpv4Cidr(num, "10.0.0.0", 8) || // RFC1918
      inIpv4Cidr(num, "100.64.0.0", 10) || // CGNAT
      inIpv4Cidr(num, "127.0.0.0", 8) || // Loopback
      inIpv4Cidr(num, "169.254.0.0", 16) || // Link-local / cloud metadata
      inIpv4Cidr(num, "172.16.0.0", 12) || // RFC1918
      inIpv4Cidr(num, "192.0.0.0", 24) || // IETF protocol assignments
      inIpv4Cidr(num, "192.0.2.0", 24) || // TEST-NET-1
      inIpv4Cidr(num, "192.168.0.0", 16) || // RFC1918
      inIpv4Cidr(num, "198.18.0.0", 15) || // Benchmarking
      inIpv4Cidr(num, "198.51.100.0", 24) || // TEST-NET-2
      inIpv4Cidr(num, "203.0.113.0", 24) || // TEST-NET-3
      inIpv4Cidr(num, "224.0.0.0", 4) || // Multicast
      inIpv4Cidr(num, "240.0.0.0", 4) // Reserved / broadcast
    );
  }

  if (ipVersion === 6) {
    const g = expandIpv6(cleaned);
    if (!g || g.length !== 8) return true;
    const g0 = g[0]!;
    const g1 = g[1]!;
    const g2 = g[2]!;
    const g3 = g[3]!;
    const g4 = g[4]!;
    const g5 = g[5]!;
    const g6 = g[6]!;
    const g7 = g[7]!;

    const allZero = g.every((n) => n === 0);
    if (allZero) return true; // ::/128 unspecified

    const isLoopback = g.slice(0, 7).every((n) => n === 0) && g7 === 1;
    if (isLoopback) return true; // ::1/128

    // IPv4-compatible IPv6 ::/96 (deprecated, non-public)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return true;
    }

    // IPv4-mapped IPv6 ::ffff:0:0/96
    const isIpv4Mapped =
      g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff;
    if (isIpv4Mapped) {
      const a = (g6 >>> 8) & 0xff;
      const b = g6 & 0xff;
      const c = (g7 >>> 8) & 0xff;
      const d = g7 & 0xff;
      return isPrivateOrReservedIp(`${a}.${b}.${c}.${d}`);
    }

    // 64:ff9b::/96 NAT64 well-known prefix (embedded IPv4)
    if (
      g0 === 0x0064 &&
      g1 === 0xff9b &&
      g2 === 0 &&
      g3 === 0 &&
      g4 === 0 &&
      g5 === 0
    ) {
      const a = (g6 >>> 8) & 0xff;
      const b = g6 & 0xff;
      const c = (g7 >>> 8) & 0xff;
      const d = g7 & 0xff;
      return isPrivateOrReservedIp(`${a}.${b}.${c}.${d}`);
    }

    // fc00::/7 Unique Local Address (ULA)
    if ((g0 & 0xfe00) === 0xfc00) return true;

    // fe80::/10 Link-local unicast & fec0::/10 deprecated site-local
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;

    // ff00::/8 Multicast
    if ((g0 & 0xff00) === 0xff00) return true;

    // 2001:db8::/32 Documentation
    if (g0 === 0x2001 && g1 === 0x0db8) return true;

    return false;
  }

  // Unparseable IP is treated as unsafe
  return true;
}

export async function defaultDnsLookup(hostname: string): Promise<DnsAddressRecord[]> {
  const results = await dns.lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => ({
    address: r.address,
    family: r.family === 6 ? 6 : 4,
  }));
}

export interface ValidatedSsrfTarget {
  url: URL;
  normalizedHostname: string;
  resolvedIps: string[];
  resolvedRecords: DnsAddressRecord[];
}

/**
 * Validates URL syntax, enforces HTTPS-only, rejects embedded credentials,
 * blocks private/reserved hostnames & IP literals, and resolves DNS to verify
 * every returned IP is publicly routable (mitigating DNS rebinding).
 */
export async function validateUrlForSsrf(
  rawUrl: string,
  dnsLookup: DnsLookupFn = defaultDnsLookup,
): Promise<ValidatedSsrfTarget> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError("invalid_url", rawUrl, `Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== "https:") {
    throw new SsrfBlockedError(
      "non_https_protocol",
      rawUrl,
      `Only HTTPS URLs are permitted (got ${parsed.protocol})`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError(
      "credentials_in_url",
      rawUrl,
      "URLs containing embedded credentials are forbidden",
    );
  }

  if (parsed.port && parsed.port !== "443") {
    throw new SsrfBlockedError(
      "non_standard_port",
      rawUrl,
      `Only default HTTPS port 443 is permitted (got port ${parsed.port})`,
    );
  }

  const hostname = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!hostname) {
    throw new SsrfBlockedError("empty_hostname", rawUrl, "URL hostname is empty");
  }

  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new SsrfBlockedError(
      "blocked_hostname",
      rawUrl,
      `Hostname "${hostname}" is blocked by SSRF policy`,
    );
  }

  const ipFamily = net.isIP(hostname);
  if (ipFamily !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new SsrfBlockedError(
        "private_ip_literal",
        rawUrl,
        `Private or reserved IP "${hostname}" is blocked by SSRF policy`,
      );
    }
    const family: 4 | 6 = ipFamily === 6 ? 6 : 4;
    return {
      url: parsed,
      normalizedHostname: hostname,
      resolvedIps: [hostname],
      resolvedRecords: [{ address: hostname, family }],
    };
  }

  let records: DnsAddressRecord[];
  try {
    records = await dnsLookup(hostname);
  } catch {
    throw new SsrfBlockedError(
      "dns_resolution_failed",
      rawUrl,
      `Failed to resolve hostname "${hostname}"`,
    );
  }

  if (!records || records.length === 0) {
    throw new SsrfBlockedError(
      "dns_no_records",
      rawUrl,
      `Hostname "${hostname}" resolved to no IP addresses`,
    );
  }

  const resolvedIps: string[] = [];
  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new SsrfBlockedError(
        "private_ip_resolved",
        rawUrl,
        `Hostname "${hostname}" resolved to private/reserved IP "${record.address}"`,
      );
    }
    resolvedIps.push(record.address);
  }

  return {
    url: parsed,
    normalizedHostname: hostname,
    resolvedIps,
    resolvedRecords: records,
  };
}

/**
 * Returns a Node `net.LookupFunction` pinned to already-validated public IP records
 * so the HTTPS transport never performs a second unvalidated DNS lookup (closes DNS-rebinding TOCTOU).
 */
export function createPinnedDnsLookup(
  records: readonly DnsAddressRecord[],
): net.LookupFunction {
  if (records.length === 0) {
    throw new Error("Pinned DNS lookup requires at least one validated IP record");
  }
  return (_hostname, options, callback) => {
    if (options.all) {
      callback(
        null,
        records.map((r) => ({ address: r.address, family: r.family })),
      );
      return;
    }
    const requestedFamily = options.family;
    const matched =
      requestedFamily === 4 || requestedFamily === 6
        ? records.find((r) => r.family === requestedFamily) ?? records[0]!
        : records[0]!;
    callback(null, matched.address, matched.family);
  };
}

function createPinnedHttpsFetch(
  records: readonly DnsAddressRecord[],
  servername: string,
): FetchLike {
  const pinnedLookup = createPinnedDnsLookup(records);
  return async (input, init) => {
    const targetUrl = input instanceof URL ? input : new URL(input);
    const headersObj: Record<string, string> = {};
    if (init?.headers) {
      const hdrs = new Headers(init.headers);
      hdrs.forEach((value, key) => {
        headersObj[key] = value;
      });
    }

    const hostLabel = net.isIP(servername) === 6 ? `[${servername}]` : servername;

    return new Promise<Response>((resolve, reject) => {
      const req = https.request(
        {
          protocol: targetUrl.protocol,
          hostname: servername,
          port: targetUrl.port ? Number(targetUrl.port) : 443,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: init?.method ?? "GET",
          agent: false,
          headers: {
            host: targetUrl.port ? `${hostLabel}:${targetUrl.port}` : hostLabel,
            ...headersObj,
          },
          lookup: pinnedLookup,
          servername: net.isIP(servername) === 0 ? servername : undefined,
          signal: init?.signal ?? undefined,
        },
        (res) => {
          const status = res.statusCode ?? 502;
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (value === undefined) continue;
            if (Array.isArray(value)) {
              for (const item of value) {
                responseHeaders.append(key, item);
              }
            } else {
              responseHeaders.set(key, value);
            }
          }

          const isNullBodyStatus = status === 204 || status === 205 || status === 304;
          if (isNullBodyStatus) {
            res.resume();
            resolve(new Response(null, { status, headers: responseHeaders }));
            return;
          }

          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              let settled = false;
              res.on("data", (chunk: Buffer | Uint8Array) => {
                if (settled) return;
                controller.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
              });
              res.on("end", () => {
                if (settled) return;
                settled = true;
                controller.close();
              });
              res.on("error", (err) => {
                if (settled) return;
                settled = true;
                controller.error(err);
              });
              res.on("close", () => {
                if (!settled && !res.complete) {
                  settled = true;
                  controller.error(new Error("HTTPS response stream closed before completion"));
                }
              });
            },
            cancel() {
              res.destroy();
              req.destroy();
            },
          });

          resolve(new Response(stream, { status, headers: responseHeaders }));
        },
      );

      req.on("error", (err) => {
        reject(err);
      });
      req.end();
    });
  };
}

async function readResponseWithSizeLimit(
  response: Response,
  maxBytes: number,
  targetUrl: string,
): Promise<{ text: string; byteLength: number }> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new SsrfBlockedError(
        "response_too_large",
        targetUrl,
        `Response Content-Length (${declared}) exceeds limit (${maxBytes} bytes)`,
      );
    }
  }

  if (!response.body) {
    const text = await response.text();
    const byteLength = Buffer.byteLength(text, "utf8");
    if (byteLength > maxBytes) {
      throw new SsrfBlockedError(
        "response_too_large",
        targetUrl,
        `Response body (${byteLength} bytes) exceeds limit (${maxBytes} bytes)`,
      );
    }
    return { text, byteLength };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new SsrfBlockedError(
            "response_too_large",
            targetUrl,
            `Response stream exceeded size limit (${maxBytes} bytes)`,
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const combined = Buffer.concat(chunks);
  return { text: combined.toString("utf8"), byteLength: combined.byteLength };
}

/**
 * Fetches an external HTTPS resource with strict SSRF protection:
 * - HTTPS only, public IPs only
 * - DNS revalidation on initial URL and EVERY redirect hop (`redirect: "manual"`)
 * - Bounded redirect count, timeout, and response byte size
 */
export async function safeFetchText(
  rawUrl: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;

  let currentUrl = rawUrl;
  let redirectCount = 0;

  while (true) {
    const validated = await validateUrlForSsrf(currentUrl, dnsLookup);
    options.onBeforeRequest?.(validated.url, redirectCount);

    const fetchImpl =
      options.fetchImpl ??
      createPinnedHttpsFetch(validated.resolvedRecords, validated.normalizedHostname);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      let response: Response;
      try {
        response = await fetchImpl(validated.url.toString(), {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            "user-agent": "xcura-source-retriever/1.1 (+https://xcura.local)",
            accept: "text/html, text/plain, application/json;q=0.9",
            ...(options.headers ?? {}),
          },
        });
      } catch (err) {
        if (err instanceof SsrfBlockedError) {
          throw err;
        }
        if (controller.signal.aborted) {
          throw new SsrfBlockedError(
            "fetch_timeout",
            currentUrl,
            `Source fetch timed out after ${timeoutMs}ms`,
          );
        }
        throw new SsrfBlockedError(
          "fetch_network_error",
          currentUrl,
          err instanceof Error ? err.message : "Network fetch error",
        );
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => {});
        if (!location) {
          throw new SsrfBlockedError(
            "redirect_missing_location",
            currentUrl,
            `Redirect (${response.status}) missing Location header`,
          );
        }
        redirectCount += 1;
        if (redirectCount > maxRedirects) {
          throw new SsrfBlockedError(
            "too_many_redirects",
            currentUrl,
            `Exceeded maximum redirect hops (${maxRedirects})`,
          );
        }
        try {
          currentUrl = new URL(location, validated.url).toString();
        } catch {
          throw new SsrfBlockedError(
            "invalid_redirect_url",
            location,
            `Invalid redirect Location: ${location}`,
          );
        }
        continue;
      }

      if (response.status < 200 || response.status >= 300) {
        await response.body?.cancel().catch(() => {});
        throw new SsrfBlockedError(
          "http_error",
          currentUrl,
          `Source returned HTTP ${response.status}`,
        );
      }

      const { text, byteLength } = await readResponseWithSizeLimit(response, maxBytes, currentUrl);
      return {
        finalUrl: validated.url.toString(),
        status: response.status,
        contentType: response.headers.get("content-type") ?? "text/plain",
        bodyText: text,
        byteLength,
        resolvedIps: validated.resolvedIps,
        redirectCount,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
