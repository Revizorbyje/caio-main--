import { v } from 'convex/values'
import { internalMutation } from './_generated/server'
import { now } from './lib/ids'

const LOCK_MS = 5 * 60 * 1000

// Atomic: of two simultaneous calls, only one gets the lock.
export const acquire = internalMutation({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, args) => {
    const workspace = await ctx.db.get(args.workspaceId)
    if (!workspace) return { acquired: false }
    const t = now()
    if ((workspace.auditLockUntil ?? 0) > t) return { acquired: false }
    await ctx.db.patch(args.workspaceId, { auditLockUntil: t + LOCK_MS })
    return { acquired: true }
  },
})

export const release = internalMutation({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.workspaceId, { auditLockUntil: undefined })
  },
})