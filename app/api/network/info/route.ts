/**
 * Network info endpoint for the toolkit's Network Info tool.
 *
 * Returns the wrapper host's hostname, its non-internal network
 * interfaces, and the DNS servers Node has resolved from the system.
 * Auth-gated so anonymous users can't enumerate the server.
 */
import { NextRequest, NextResponse } from 'next/server'
import os from 'node:os'
import dns from 'node:dns'
import { readSession, AUTH_ENABLED } from '@/lib/auth/session'

export async function GET(req: NextRequest) {
  if (AUTH_ENABLED) {
    const session = readSession(req)
    if (!session) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
    }
  }

  const hostname = os.hostname()

  const interfaces = os.networkInterfaces()
  const localIps: Array<{ interface: string; address: string; family: string }> = []
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue
    for (const a of addrs) {
      if (a.internal) continue
      const family = (a as { family: string | number }).family
      localIps.push({
        interface: name,
        address: a.address,
        family: typeof family === 'string' ? family : `IPv${family}`,
      })
    }
  }

  let dnsServers: string[] = []
  try {
    dnsServers = dns.getServers()
  } catch {
    // ignore — leave empty
  }

  return NextResponse.json({ hostname, localIps, dnsServers })
}
