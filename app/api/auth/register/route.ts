import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createUser, findUserByUsername } from '@/lib/auth/db'
import { hashPassword, signSession, setSessionCookie, AUTH_ENABLED } from '@/lib/auth/session'

const RegisterSchema = z.object({
  // 3-32 chars, alphanumeric + underscore + dash. Stored lowercase.
  username: z
    .string()
    .min(3)
    .max(32)
    .regex(/^[a-zA-Z0-9_-]+$/, 'Username may only contain letters, numbers, underscore and dash'),
  password: z.string().min(8).max(128),
  /** Required when AUTH_INVITE_CODE is set on the server. */
  inviteCode: z.string().max(256).optional(),
})

/**
 * If AUTH_INVITE_CODE is set, registration requires the user to supply
 * a matching `inviteCode`. Lets the deployment gate sign-ups to people
 * who've been given the code without having to wire up an admin-only
 * invite list. Unset = open registration.
 */
const EXPECTED_INVITE_CODE = process.env.AUTH_INVITE_CODE || ''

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
  const { username, password, inviteCode } = parsed.data

  if (EXPECTED_INVITE_CODE) {
    if (!inviteCode || inviteCode !== EXPECTED_INVITE_CODE) {
      return NextResponse.json({ error: 'Invalid invite code' }, { status: 403 })
    }
  }

  if (findUserByUsername(username)) {
    return NextResponse.json({ error: 'Username already taken' }, { status: 409 })
  }

  const hash = await hashPassword(password)
  const user = createUser(username, hash)
  const token = signSession(user)
  const res = NextResponse.json({
    user: { id: user.id, username: user.username, role: user.role },
  })
  setSessionCookie(res, token)
  return res
}

/**
 * Lets the toolkit know whether to render the invite code input. Returns
 * a boolean only — the actual code stays on the server.
 */
export async function GET() {
  if (!AUTH_ENABLED) {
    return NextResponse.json({ inviteRequired: false }, { status: 200 })
  }
  return NextResponse.json({ inviteRequired: !!EXPECTED_INVITE_CODE })
}
