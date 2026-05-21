import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createUser, findUserByEmail } from '@/lib/auth/db'
import { hashPassword, signSession, setSessionCookie, AUTH_ENABLED } from '@/lib/auth/session'

const RegisterSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(8).max(128),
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
  const parsed = RegisterSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid input', details: parsed.error.flatten() },
      { status: 400 },
    )
  }
  const { email, password } = parsed.data

  if (findUserByEmail(email)) {
    return NextResponse.json({ error: 'Email already registered' }, { status: 409 })
  }

  const hash = await hashPassword(password)
  const user = createUser(email, hash)
  const token = signSession(user)
  const res = NextResponse.json({
    user: { id: user.id, email: user.email, role: user.role },
  })
  setSessionCookie(res, token)
  return res
}
