/**
 * Authenticated HTTP proxy for the dev-utils-toolkit's API Tester.
 *
 * The toolkit runs in a browser and can only fetch CORS-friendly URLs,
 * which rules out almost every real-world API. This route lets a logged-
 * in user POST {url, method, headers, body, timeoutMs} and get back the
 * upstream response without needing CORS.
 *
 * Guardrails:
 *   - Requires AUTH_ENABLED and a valid session cookie.
 *   - SSRF guard rejects private / loopback / link-local addresses
 *     (see lib/http-proxy/ssrf-guard.ts).
 *   - Hard caps: 15s timeout, 10 MB request body, 10 MB response body.
 *   - Hop-by-hop / sensitive headers (cookie, authorization, host) from
 *     the toolkit are passed through verbatim — the user owns the
 *     credentials they're sending. The wrapper does NOT add its own
 *     session cookie to upstream calls.
 *   - Response is base64-encoded only when the upstream content-type
 *     isn't a known text type, so the toolkit can render binary correctly.
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { readSession, AUTH_ENABLED } from '@/lib/auth/session'
import { guardUrl } from '@/lib/http-proxy/ssrf-guard'

const MAX_BODY_BYTES = 10 * 1024 * 1024 // 10 MB
const DEFAULT_TIMEOUT_MS = 15_000
const MAX_TIMEOUT_MS = 60_000

const HEADER_SCHEMA = z
  .record(z.string().min(1).max(256), z.string().max(8192))
  .optional()

const ProxyRequestSchema = z.object({
  url: z.string().url().max(2048),
  method: z
    .enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
    .default('GET'),
  headers: HEADER_SCHEMA,
  /** UTF-8 string body. For binary, encode as base64 + set bodyIsBase64. */
  body: z.string().max(MAX_BODY_BYTES).optional(),
  bodyIsBase64: z.boolean().optional(),
  timeoutMs: z.number().int().min(100).max(MAX_TIMEOUT_MS).optional(),
})

const TEXT_CONTENT_TYPES = [
  'application/json',
  'application/javascript',
  'application/xml',
  'application/x-www-form-urlencoded',
  'application/graphql',
  'application/yaml',
  'application/x-yaml',
  'text/',
  '+json',
  '+xml',
]

function isTextContentType(ct: string | null): boolean {
  if (!ct) return true // assume text when unknown
  const lower = ct.toLowerCase()
  return TEXT_CONTENT_TYPES.some((t) => lower.includes(t))
}

/**
 * Read the upstream response into memory, capped at MAX_BODY_BYTES. Aborts
 * the stream as soon as the cap is hit so we don't pull a gigabyte before
 * complaining.
 */
async function readCappedBody(res: Response): Promise<{
  text?: string
  base64?: string
  truncated: boolean
  byteLength: number
}> {
  const reader = res.body?.getReader()
  if (!reader) return { text: '', truncated: false, byteLength: 0 }
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    if (!value) continue
    if (total + value.byteLength > MAX_BODY_BYTES) {
      const remaining = MAX_BODY_BYTES - total
      if (remaining > 0) chunks.push(value.subarray(0, remaining))
      total += value.byteLength
      truncated = true
      try {
        await reader.cancel()
      } catch {
        // ignore
      }
      break
    }
    chunks.push(value)
    total += value.byteLength
  }
  // Reassemble
  const merged = new Uint8Array(Math.min(total, MAX_BODY_BYTES))
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.byteLength
  }
  const contentType = res.headers.get('content-type')
  if (isTextContentType(contentType)) {
    try {
      const text = new TextDecoder('utf-8', { fatal: false }).decode(merged)
      return { text, truncated, byteLength: total }
    } catch {
      // fall through to base64
    }
  }
  // base64 encode
  const base64 = Buffer.from(merged).toString('base64')
  return { base64, truncated, byteLength: total }
}

export async function POST(req: NextRequest) {
  if (!AUTH_ENABLED) {
    return NextResponse.json(
      { error: 'http-proxy requires AUTH_ENABLED on this deployment' },
      { status: 404 },
    )
  }
  const session = readSession(req)
  if (!session) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const parsed = ProxyRequestSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid input', details: parsed.error.flatten() },
      { status: 400 },
    )
  }
  const { url, method, headers, body: reqBody, bodyIsBase64, timeoutMs } = parsed.data

  // SSRF guard.
  const guard = await guardUrl(url)
  if (!guard.ok) {
    return NextResponse.json(
      { error: 'URL blocked by SSRF guard', reason: guard.reason },
      { status: 400 },
    )
  }

  // Strip headers a client shouldn't be allowed to set arbitrarily.
  const cleanHeaders = new Headers()
  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      const lower = k.toLowerCase()
      // Forbid hop-by-hop and a few others that don't make sense to forward.
      if (
        lower === 'host' ||
        lower === 'content-length' ||
        lower === 'connection' ||
        lower === 'keep-alive' ||
        lower === 'transfer-encoding' ||
        lower === 'upgrade' ||
        lower === 'expect'
      ) {
        continue
      }
      cleanHeaders.set(k, v)
    }
  }

  // Decode body if marked base64.
  let fetchBody: BodyInit | undefined
  if (reqBody !== undefined) {
    if (bodyIsBase64) {
      try {
        fetchBody = Buffer.from(reqBody, 'base64')
      } catch {
        return NextResponse.json({ error: 'Invalid base64 body' }, { status: 400 })
      }
    } else {
      fetchBody = reqBody
    }
  }

  // GET / HEAD must not have a body.
  if ((method === 'GET' || method === 'HEAD') && fetchBody !== undefined) {
    return NextResponse.json(
      { error: `${method} requests cannot have a body` },
      { status: 400 },
    )
  }

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const startedAt = Date.now()

  let upstream: Response
  try {
    upstream = await fetch(url, {
      method,
      headers: cleanHeaders,
      body: fetchBody,
      redirect: 'follow',
      signal: ac.signal,
    })
  } catch (e) {
    clearTimeout(timer)
    const aborted = e instanceof Error && e.name === 'AbortError'
    return NextResponse.json(
      {
        error: aborted ? 'Upstream timed out' : 'Upstream fetch failed',
        message: e instanceof Error ? e.message : 'unknown',
      },
      { status: aborted ? 504 : 502 },
    )
  }
  clearTimeout(timer)
  const durationMs = Date.now() - startedAt

  const responseHeaders: Record<string, string> = {}
  upstream.headers.forEach((value, key) => {
    responseHeaders[key] = value
  })

  const { text, base64, truncated, byteLength } = await readCappedBody(upstream)

  return NextResponse.json({
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
    body: text,
    bodyBase64: base64,
    bodyIsBase64: base64 !== undefined,
    truncated,
    byteLength,
    durationMs,
    finalUrl: upstream.url,
  })
}
