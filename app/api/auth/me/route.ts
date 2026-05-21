import { NextRequest, NextResponse } from 'next/server'
import { readSession, AUTH_ENABLED, DAILY_QUOTA } from '@/lib/auth/session'
import { countCallsLast24h } from '@/lib/auth/db'

export async function GET(req: NextRequest) {
  if (!AUTH_ENABLED) {
    return NextResponse.json({ authEnabled: false }, { status: 200 })
  }
  const session = readSession(req)
  if (!session) {
    return NextResponse.json({ authEnabled: true, user: null }, { status: 200 })
  }
  const { user } = session
  const calls = countCallsLast24h(user.id)
  return NextResponse.json({
    authEnabled: true,
    user: {
      id: user.id,
      email: user.email,
      role: user.role,
    },
    quota: {
      daily: DAILY_QUOTA,
      used: calls,
      remaining: user.role === 'admin' ? null : Math.max(0, DAILY_QUOTA - calls),
    },
  })
}
