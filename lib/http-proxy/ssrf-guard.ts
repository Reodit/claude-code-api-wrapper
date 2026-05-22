/**
 * SSRF (server-side request forgery) guard for the /api/http-proxy route.
 *
 * Logged-in users post arbitrary URLs to be fetched from the wrapper.
 * Without a guard they could ask us to GET http://10.0.0.1/admin or
 * http://169.254.169.254/latest/meta-data (AWS / GCP metadata service).
 *
 * Strategy:
 *   1. Reject non-http(s) schemes outright.
 *   2. Reject hostnames that look obviously local (`localhost`, `*.local`,
 *      `*.internal`, etc.) BEFORE DNS — defense in depth.
 *   3. Resolve the hostname via dns.lookup (returns all v4/v6 addresses)
 *      and reject if ANY resolved address is in a private / loopback /
 *      link-local / unique-local / multicast range.
 *
 * This is a best-effort check. A determined attacker could pull a
 * DNS-rebinding trick, but for our threat model (invite-only users) it's
 * sufficient. If we ever need stricter, we should re-resolve right before
 * the fetch and pin the address.
 */
import dns from 'node:dns/promises'
import net from 'node:net'

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'ip6-localhost',
  'ip6-loopback',
  'broadcasthost',
])

const BLOCKED_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.intranet',
  '.private',
  '.lan',
  '.corp',
  '.home',
  '.home.arpa',
]

/** Common cloud metadata service hostnames — explicit deny. */
const BLOCKED_HOSTNAME_EXACT = [
  'metadata.google.internal',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal',
]

function ipv4InCidr(ip: string, network: string, bits: number): boolean {
  const ipNum = ipv4ToInt(ip)
  const netNum = ipv4ToInt(network)
  if (ipNum === null || netNum === null) return false
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0
  return (ipNum & mask) === (netNum & mask)
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let n = 0
  for (const p of parts) {
    const v = Number(p)
    if (!Number.isInteger(v) || v < 0 || v > 255) return null
    n = (n << 8) | v
  }
  return n >>> 0
}

function isPrivateIpv4(ip: string): boolean {
  // RFC 1918 private + loopback + link-local + CGNAT + reserved.
  return (
    ipv4InCidr(ip, '10.0.0.0', 8) ||
    ipv4InCidr(ip, '172.16.0.0', 12) ||
    ipv4InCidr(ip, '192.168.0.0', 16) ||
    ipv4InCidr(ip, '127.0.0.0', 8) ||
    ipv4InCidr(ip, '169.254.0.0', 16) ||
    ipv4InCidr(ip, '100.64.0.0', 10) ||
    ipv4InCidr(ip, '0.0.0.0', 8) ||
    ipv4InCidr(ip, '224.0.0.0', 4) || // multicast
    ipv4InCidr(ip, '240.0.0.0', 4) // reserved future
  )
}

function isPrivateIpv6(ip: string): boolean {
  const lower = ip.toLowerCase()
  if (lower === '::1' || lower === '::') return true
  // Loopback / unspecified / link-local / unique-local / IPv4-mapped private.
  if (lower.startsWith('fe80:')) return true // link-local
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true // ULA fc00::/7
  if (lower.startsWith('ff')) return true // multicast
  // IPv4-mapped (::ffff:a.b.c.d) — recheck against v4 rules.
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped && isPrivateIpv4(mapped[1])) return true
  return false
}

export interface GuardResult {
  ok: boolean
  reason?: string
}

function isBlockedHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  if (BLOCKED_HOSTNAMES.has(lower)) return true
  if (BLOCKED_HOSTNAME_EXACT.includes(lower)) return true
  for (const suffix of BLOCKED_HOSTNAME_SUFFIXES) {
    if (lower.endsWith(suffix)) return true
  }
  return false
}

export async function guardUrl(rawUrl: string): Promise<GuardResult> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { ok: false, reason: 'Invalid URL' }
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `Scheme '${parsed.protocol}' not allowed (http/https only)` }
  }

  const hostname = parsed.hostname

  // Block by name first.
  if (isBlockedHostname(hostname)) {
    return { ok: false, reason: `Hostname '${hostname}' is blocked` }
  }

  // Reject userinfo on the URL (e.g. http://internal@evil/) — confuses parsing.
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'URLs with userinfo (user:pass@) are not allowed' }
  }

  // If the hostname is already a literal IP, check directly.
  const ipVersion = net.isIP(hostname)
  if (ipVersion === 4) {
    if (isPrivateIpv4(hostname)) {
      return { ok: false, reason: `Address ${hostname} is in a private/reserved range` }
    }
    return { ok: true }
  }
  if (ipVersion === 6) {
    const stripped = hostname.replace(/^\[|\]$/g, '')
    if (isPrivateIpv6(stripped)) {
      return { ok: false, reason: `Address ${hostname} is in a private/reserved range` }
    }
    return { ok: true }
  }

  // DNS resolve and check every address.
  try {
    const addrs = await dns.lookup(hostname, { all: true })
    if (addrs.length === 0) {
      return { ok: false, reason: `Could not resolve hostname '${hostname}'` }
    }
    for (const a of addrs) {
      if (a.family === 4 && isPrivateIpv4(a.address)) {
        return { ok: false, reason: `Hostname '${hostname}' resolves to private address ${a.address}` }
      }
      if (a.family === 6 && isPrivateIpv6(a.address)) {
        return { ok: false, reason: `Hostname '${hostname}' resolves to private address ${a.address}` }
      }
    }
  } catch (e) {
    return { ok: false, reason: `DNS lookup failed: ${e instanceof Error ? e.message : 'unknown'}` }
  }

  return { ok: true }
}
