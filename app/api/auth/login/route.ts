import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { findUserByUsername } from '@/lib/auth/db'
import { verifyPassword, signSession, setSessionCookie, AUTH_ENABLED } from '@/lib/auth/session'

const LoginSchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(128),
})

export async function POST(req: NextRequest) {
  if (!AUTH_ENABLED) {
    return NextResponse.json({ error: 'Auth not enabled on this deployment' }, { status: 404 })
  }
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }
  const parsed = LoginSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid input' }, { status: 400 })
  }
  const { username, password } = parsed.data

  const user = findUserByUsername(username)
  if (!user) {
    // Same response shape as wrong password to not leak account existence.
    return NextResponse.json({ error: 'Invalid username or password' }, { status: 401 })
  }
  const ok = await verifyPassword(password, user.password_hash)
  if (!ok) {
    return NextResponse.json({ error: 'Invalid username or password' }, { status: 401 })
  }

  const token = signSession(user)
  const res = NextResponse.json({
    user: { id: user.id, username: user.username, role: user.role },
  })
  setSessionCookie(res, token)
  return res
}
