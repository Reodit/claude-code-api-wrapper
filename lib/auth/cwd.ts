import path from 'node:path'
import fs from 'node:fs'

const USER_CWD_ROOT = path.join(process.cwd(), 'data', 'user-cwd')

/**
 * Per-user working directory. `claude` derives its memory path from cwd
 * (see ~/.claude/projects/<encoded-cwd>/memory/), so giving each user a
 * distinct cwd transparently isolates their memory across requests.
 */
export function ensureUserCwd(userId: number): string {
  const dir = path.join(USER_CWD_ROOT, String(userId), 'cwd')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Locked-down tool list for the dev-utils-toolkit. None of the AI features
 * need Claude to call tools — they're all pure text/file-in, text-out. So
 * we block everything that could touch the host filesystem, network, or
 * MCP integrations regardless of what the client sent.
 */
export const SAFE_TOOL_POLICY = {
  // Empty allowedTools is interpreted as "no tools allowed" by the wrapper's
  // arg builder (it skips the --allowedTools flag when length is 0). We
  // pair it with an explicit disallow list as belt-and-suspenders.
  allowedTools: [] as string[],
  disallowedTools: [
    'Bash',
    'Read',
    'Write',
    'Edit',
    'NotebookEdit',
    'WebSearch',
    'WebFetch',
    'Glob',
    'Grep',
    'TodoWrite',
    'Task',
    'mcp__*',
  ],
}
