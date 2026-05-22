/**
 * Auth-gated ping endpoint for the toolkit's Network Info tool.
 *
 * Spawns the system `ping` binary against a sanitized host. The host
 * string is rejected unless it matches a strict hostname / IP literal
 * regex — passed straight into `spawn` argv (no shell), but the regex is
 * defense in depth.
 *
 *   POST /api/network/ping
 *   body: { host: string }
 *   resp: { output: string, durationMs: number }
 */
import { NextRequest, NextResponse } from 'next/server'
import { spawn } from 'node:child_process'
import { z } from 'zod'
import { readSession, AUTH_ENABLED } from '@/lib/auth/session'

const HOST_RE = /^[a-zA-Z0-9.\-:]+$/ // IPv4 / IPv6 / dotted hostname
const MAX_OUTPUT_BYTES = 32 * 1024
const TIMEOUT_MS = 10_000

const PingSchema = z.object({
  host: z
    .string()
    .min(1)
    .max(253)
    .regex(HOST_RE, 'Host must contain only letters, digits, dots, hyphens and colons'),
})

export async function POST(req: NextRequest) {
  if (AUTH_ENABLED) {
    const session = readSession(req)
    if (!session) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
    }
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const parsed = PingSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid host', details: parsed.error.flatten() },
      { status: 400 },
    )
  }
  const { host } = parsed.data

  const startedAt = Date.now()

  const result = await new Promise<{
    output: string
    code: number | null
    error?: string
  }>((resolve) => {
    let stdout = ''
    let stderr = ''
    let truncated = false
    let child
    try {
      // -c 4: 4 echo requests
      // -W 2: per-reply timeout 2s (Linux). On macOS this means total timeout in seconds.
      child = spawn('ping', ['-c', '4', '-W', '2', host])
    } catch (e) {
      resolve({
        output: '',
        code: null,
        error: e instanceof Error ? e.message : 'spawn failed',
      })
      return
    }

    const append = (buf: Buffer, into: 'out' | 'err') => {
      const total = stdout.length + stderr.length
      const remaining = MAX_OUTPUT_BYTES - total
      if (remaining <= 0) {
        truncated = true
        return
      }
      const chunk = buf.length > remaining ? buf.subarray(0, remaining) : buf
      if (into === 'out') stdout += chunk.toString('utf8')
      else stderr += chunk.toString('utf8')
      if (buf.length > remaining) {
        truncated = true
        try {
          child?.kill('SIGTERM')
        } catch {
          // ignore
        }
      }
    }

    child.stdout.on('data', (b) => append(b, 'out'))
    child.stderr.on('data', (b) => append(b, 'err'))

    const killTimer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
    }, TIMEOUT_MS)

    child.on('error', (e) => {
      clearTimeout(killTimer)
      resolve({
        output: '',
        code: null,
        error: e instanceof Error ? e.message : 'spawn error',
      })
    })

    child.on('close', (code) => {
      clearTimeout(killTimer)
      const combined =
        (stdout || '') +
        (stderr ? `\n[stderr]\n${stderr}` : '') +
        (truncated ? '\n[output truncated]' : '')
      resolve({ output: combined, code })
    })
  })

  const durationMs = Date.now() - startedAt

  if (result.error) {
    if (result.error.includes('ENOENT')) {
      return NextResponse.json(
        { error: 'ping binary not available on the wrapper host' },
        { status: 503 },
      )
    }
    return NextResponse.json(
      { error: result.error, durationMs },
      { status: 502 },
    )
  }

  return NextResponse.json({ output: result.output, code: result.code, durationMs })
}
