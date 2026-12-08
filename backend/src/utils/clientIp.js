const net = require("net");

/**
 * Express trust-proxy hop count.
 * 1 trusts a single reverse proxy. 0 (or an invalid value) keeps req.ip as the socket address.
 * Never use `true`, which would accept a client-supplied leftmost X-Forwarded-For.
 */
function resolveTrustProxySetting(env = process.env) {
  const hops = Number(env.TRUST_PROXY_HOPS ?? 1);
  return Number.isFinite(hops) && hops > 0 ? hops : false;
}

/**
 * Strip IPv4-mapped IPv6, zone ids, and an IPv4 port so the value matches the anti-fraud script.
 */
function normalizeIp(ip) {
  if (ip == null) return null;

  let value = String(ip).trim();
  if (!value) return null;

  if (value.startsWith("[") && value.includes("]")) {
    value = value.slice(1, value.indexOf("]"));
  }

  const zoneIndex = value.indexOf("%");
  if (zoneIndex !== -1) {
    value = value.slice(0, zoneIndex);
  }

  if (value.toLowerCase().startsWith("::ffff:")) {
    value = value.slice("::ffff:".length);
  }

  if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(value)) {
    value = value.slice(0, value.lastIndexOf(":"));
  }

  return value || null;
}

function isNonPublicIpv4(ip) {
  const parts = ip.split(".").map((part) => Number(part));
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isNonPublicIpv6(ip) {
  const lower = ip.toLowerCase();
  if (lower === "::" || lower === "::1") return true;

  const mapped = lower.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return !isPublicCustomerIp(mapped[1]);

  if (lower.startsWith("fe80:")) return true;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
  if (lower.startsWith("ff")) return true;
  return false;
}

/**
 * Public customer addresses only. Loopback, RFC1918, link-local, and CGNAT are rejected.
 */
function isPublicCustomerIp(ip) {
  const normalized = normalizeIp(ip);
  if (!normalized) return false;

  const kind = net.isIP(normalized);
  if (kind === 4) return !isNonPublicIpv4(normalized);
  if (kind === 6) return !isNonPublicIpv6(normalized);
  return false;
}

/**
 * Customer IP from Express `req.ip` after `trust proxy` is set.
 * The raw X-Forwarded-For header is logged as untrusted and is never used as the result.
 * Returns null when the framework address is missing or not a public customer IP.
 */
function resolveClientIp(req) {
  const socketIp = normalizeIp(req?.socket?.remoteAddress || req?.connection?.remoteAddress);
  const rawXff = req?.headers?.["x-forwarded-for"];
  const resolved = normalizeIp(req?.ip);

  console.info(
    "[clientIp] socket=%s rawXForwardedFor=%s (untrusted) resolved=%s",
    socketIp || "none",
    rawXff == null || rawXff === "" ? "none" : String(rawXff),
    resolved || "none"
  );

  if (!isPublicCustomerIp(resolved)) {
    console.warn(
      "[clientIp] resolved address is not a public customer IP (%s). Check TRUST_PROXY_HOPS. Not forwarding a proxy or loopback address.",
      resolved || "none"
    );
    return null;
  }

  return resolved;
}

/**
 * Pass clientIp only to providers that opt in. Other providers keep their existing signatures
 * (Ooredoo validateOtp uses its third argument as a transaction id).
 */
function invokeWithClientIp(provider, method, args, clientIp) {
  if (provider && provider.forwardsClientIp && clientIp) {
    return provider[method](...args, clientIp);
  }
  return provider[method](...args);
}

module.exports = {
  resolveTrustProxySetting,
  normalizeIp,
  isPublicCustomerIp,
  resolveClientIp,
  invokeWithClientIp,
};
