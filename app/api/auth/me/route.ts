import { NextRequest, NextResponse } from 'next/server'
import { readSession, AUTH_ENABLED } from '@/lib/auth/session'

export async function GET(req: NextRequest) {
  if (!AUTH_ENABLED) {
    return NextResponse.json({ authEnabled: false }, { status: 200 })
  }
  const session = readSession(req)
  if (!session) {
    return NextResponse.json({ authEnabled: true, user: null }, { status: 200 })
  }
  const { user } = session
  return NextResponse.json({
    authEnabled: true,
    user: {
      id: user.id,
      username: user.username,
      role: user.role,
    },
  })
}
