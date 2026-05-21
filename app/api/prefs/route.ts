/**
 * Per-user preferences API used by the dev-utils-toolkit to persist
 * pinned tools, recent activity and the session counter across devices.
 *
 * GET  /api/prefs            → returns {pinned, recent, sessions} for the
 *                              logged-in user, or 401 if no session.
 * PUT  /api/prefs            → merges {pinned?, recent?, sessions?} into
 *                              the stored row. Each field is optional;
 *                              omitted fields keep their previous value.
 *
 * Only available when AUTH_ENABLED — without auth there's no concept of
 * a user, and the toolkit falls back to localStorage on the client.
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { readSession, AUTH_ENABLED } from '@/lib/auth/session'
import { getPrefs, setPrefs } from '@/lib/auth/db'

function notEnabled() {
  return NextResponse.json({ error: 'Auth not enabled on this deployment' }, { status: 404 })
}

function unauthorized() {
  return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
}

export async function GET(req: NextRequest) {
  if (!AUTH_ENABLED) return notEnabled()
  const session = readSession(req)
  if (!session) return unauthorized()
  const prefs = getPrefs(session.user.id)
  return NextResponse.json({
    pinned: JSON.parse(prefs.pinned_json),
    recent: JSON.parse(prefs.recent_json),
    sessions: JSON.parse(prefs.sessions_json),
    updatedAt: prefs.updated_at,
  })
}

const SessionStoreSchema = z.object({
  count: z.number().int().nonnegative(),
  history: z.array(z.object({ id: z.string(), at: z.number().int().nonnegative() })),
})

const PrefsPatchSchema = z.object({
  pinned: z.array(z.string()).max(100).optional(),
  recent: z.array(z.string()).max(50).optional(),
  sessions: SessionStoreSchema.optional(),
})

export async function PUT(req: NextRequest) {
  if (!AUTH_ENABLED) return notEnabled()
  const session = readSession(req)
  if (!session) return unauthorized()

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }
  const parsed = PrefsPatchSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid input', details: parsed.error.flatten() },
      { status: 400 },
    )
  }

  setPrefs(session.user.id, parsed.data)
  const fresh = getPrefs(session.user.id)
  return NextResponse.json({
    pinned: JSON.parse(fresh.pinned_json),
    recent: JSON.parse(fresh.recent_json),
    sessions: JSON.parse(fresh.sessions_json),
    updatedAt: fresh.updated_at,
  })
}
