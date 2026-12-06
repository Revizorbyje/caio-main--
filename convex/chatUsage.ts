import { v } from 'convex/values'
import { internalMutation } from './_generated/server'
import { CHAT_LIMITS } from './prompts'

// Checks the workspace's monthly chat allowance and uses one message.
// Convex mutations are transactional, so concurrent requests can't overshoot.
export const consume = internalMutation({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, args) => {
    const workspace = await ctx.db.get(args.workspaceId)
    if (!workspace) return { allowed: false }

    const limit = CHAT_LIMITS[workspace.plan ?? 'standard'].messagesPerMonth
    const period = new Date().toISOString().slice(0, 7)

    const row = await ctx.db
      .query('chatUsage')
      .withIndex('by_workspace_period', (q) =>
        q.eq('workspaceId', args.workspaceId).eq('period', period),
      )
      .unique()

    const used = row?.count ?? 0
    if (used >= limit) return { allowed: false }

    if (row) {
      await ctx.db.patch(row._id, { count: used + 1 })
    } else {
      await ctx.db.insert('chatUsage', {
        workspaceId: args.workspaceId,
        period,
        count: 1,
      })
    }
    return { allowed: true }
  },
})