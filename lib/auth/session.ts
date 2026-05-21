/**
 * JWT-in-httpOnly-cookie session helpers.
 *
 * We use a simple JWT signed with JWT_SECRET. The token carries the user id
 * and role; everything else (email, prefs) is fetched from SQLite per
 * request. Cookie is httpOnly + Secure (in prod) + SameSite=Lax with 7-day
 * expiry, matching the JWT.
 */
import jwt from 'jsonwebtoken'
import bcrypt from 'bcryptjs'
import { NextRequest, NextResponse } from 'next/server'
import { findUserById, type UserRow } from './db'

const COOKIE_NAME = 'devutils_session'
const JWT_TTL_S = 7 * 24 * 60 * 60 // 7 days

function getSecret(): string {
  const s = process.env.JWT_SECRET
  if (!s || s.length < 16) {
    // Fall back to a dev-only constant so the wrapper boots, but surface
    // loudly. Production should set JWT_SECRET explicitly.
    if (process.env.NODE_ENV === 'production') {
      throw new Error('JWT_SECRET must be set (>= 16 chars) when AUTH_ENABLED in production')
    }
    return 'dev-only-not-for-production-use-x'
  }
  return s
}

export interface JwtPayload {
  uid: number
  role: 'user' | 'admin'
  iat?: number
  exp?: number
}

export function signSession(user: Pick<UserRow, 'id' | 'role'>): string {
  return jwt.sign({ uid: user.id, role: user.role }, getSecret(), {
    expiresIn: JWT_TTL_S,
  })
}

export function verifySession(token: string): JwtPayload | null {
  try {
    const decoded = jwt.verify(token, getSecret()) as JwtPayload
    if (typeof decoded?.uid !== 'number') return null
    return decoded
  } catch {
    return null
  }
}

/** Apply the session cookie to a NextResponse. */
export function setSessionCookie(res: NextResponse, token: string): void {
  res.cookies.set({
    name: COOKIE_NAME,
    value: token,
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: JWT_TTL_S,
  })
}

export function clearSessionCookie(res: NextResponse): void {
  res.cookies.set({
    name: COOKIE_NAME,
    value: '',
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 0,
  })
}

/** Read + verify the session from an incoming request. */
export function readSession(req: NextRequest): { user: UserRow; payload: JwtPayload } | null {
  const token = req.cookies.get(COOKIE_NAME)?.value
  if (!token) return null
  const payload = verifySession(token)
  if (!payload) return null
  const user = findUserById(payload.uid)
  if (!user) return null
  return { user, payload }
}

// --- Password hashing --------------------------------------------------------

export async function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, 10)
}

export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  return bcrypt.compare(plain, hash)
}

// --- Constants ---------------------------------------------------------------

export const AUTH_ENABLED = process.env.AUTH_ENABLED === 'true'

/**
 * Default daily quota. Admin role bypasses entirely. Override via env if
 * you want a different policy without redeploying code.
 */
export const DAILY_QUOTA = Number(process.env.AUTH_DAILY_QUOTA || '50')
