import { ConvexError, v } from 'convex/values'
import {
  action,
  internalMutation,
  internalQuery,
  query,
} from './_generated/server'
import { internal } from './_generated/api'
import { requireUser } from './lib/auth'
import { now, uuid } from './lib/ids'
import { requireRole } from './lib/rbac'
import {
  FREE_REPORT_CREDITS,
  REPORT_PACK,
  adjustCredits,
  getCreditAccount,
} from './lib/credits'
import { getPaymentProvider } from './lib/payments'
import { AUDIT_TIERS } from './prompts'

// The credit balance itself is deliberately not exposed to the UI; the client
// only learns whether a report can run right now.
export const status = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx)
    await requireRole(ctx, args.workspaceId, user._id, 'member')

    const account = await getCreditAccount(ctx, args.workspaceId)
    const balance = account?.balance ?? FREE_REPORT_CREDITS
    const workspace = await ctx.db.get(args.workspaceId)
    const cost = AUDIT_TIERS[workspace?.plan ?? 'standard'].creditCost

    return {
      canRunReport: balance >= cost,
      pack: {
        credits: REPORT_PACK.credits,
        amountPaise: REPORT_PACK.amountPaise,
        currency: REPORT_PACK.currency,
      },
    }
  },
})

const MAX_OPEN_ORDERS_PER_HOUR = 5

export const recentOpenOrders = internalQuery({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, args) => {
    const since = now() - 60 * 60 * 1000
    const recent = await ctx.db
      .query('payments')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', args.workspaceId))
      .order('desc')
      .take(50)
    return recent.filter((p) => p.status === 'created' && p.createdAt > since)
      .length
  },
})

export const createOrder = action({
  args: { workspaceId: v.id('workspaces') },
  handler: async (
    ctx,
    args,
  ): Promise<{
    orderId: string
    amountPaise: number
    currency: string
    keyId: string
    credits: number
  }> => {
    const access = await ctx.runQuery(internal.guards.workspaceAccess, {
      workspaceId: args.workspaceId,
    })
    if (!access) {
      throw new Error('Workspace access denied')
    }
    if (access.role !== 'owner' && access.role !== 'admin') {
      throw new Error('Insufficient workspace permissions')
    }

    const open: number = await ctx.runQuery(internal.billing.recentOpenOrders, {
      workspaceId: args.workspaceId,
    })
    if (open >= MAX_OPEN_ORDERS_PER_HOUR) {
      throw new ConvexError('TOO_MANY_OPEN_ORDERS')
    }

    const provider = getPaymentProvider('razorpay')
    const { orderId, publicKeyId } = await provider.createOrder({
      amountPaise: REPORT_PACK.amountPaise,
      currency: REPORT_PACK.currency,
      receipt: uuid(),
      workspaceId: args.workspaceId,
    })

    await ctx.runMutation(internal.billing.recordOrder, {
      workspaceId: args.workspaceId,
      userId: access.userId,
      razorpayOrderId: orderId,
      amount: REPORT_PACK.amountPaise,
      currency: REPORT_PACK.currency,
      credits: REPORT_PACK.credits,
    })

    return {
      orderId,
      amountPaise: REPORT_PACK.amountPaise,
      currency: REPORT_PACK.currency,
      keyId: publicKeyId,
      credits: REPORT_PACK.credits,
    }
  },
})

export const verifyPayment = action({
  args: {
    workspaceId: v.id('workspaces'),
    razorpayOrderId: v.string(),
    razorpayPaymentId: v.string(),
    razorpaySignature: v.string(),
  },
  handler: async (ctx, args): Promise<{ credited: boolean }> => {
    const access = await ctx.runQuery(internal.guards.workspaceAccess, {
      workspaceId: args.workspaceId,
    })
    if (!access) {
      throw new Error('Workspace access denied')
    }

    const provider = getPaymentProvider('razorpay')
    const valid = await provider.verifyClientSignature({
      orderId: args.razorpayOrderId,
      paymentId: args.razorpayPaymentId,
      signature: args.razorpaySignature,
    })

    if (!valid) {
      await ctx.runMutation(internal.billing.markFailed, {
        razorpayOrderId: args.razorpayOrderId,
        reason: 'Signature verification failed',
      })
      throw new ConvexError('PAYMENT_VERIFICATION_FAILED')
    }

    const credited: boolean = await ctx.runMutation(
      internal.billing.applyPayment,
      {
        razorpayOrderId: args.razorpayOrderId,
        razorpayPaymentId: args.razorpayPaymentId,
      },
    )

    return { credited }
  },
})

export const recordOrder = internalMutation({
  args: {
    workspaceId: v.id('workspaces'),
    userId: v.id('users'),
    razorpayOrderId: v.string(),
    amount: v.number(),
    currency: v.string(),
    credits: v.number(),
  },
  handler: async (ctx, args) => {
    const timestamp = now()
    await ctx.db.insert('payments', {
      uuid: uuid(),
      workspaceId: args.workspaceId,
      userId: args.userId,
      provider: 'razorpay',
      razorpayOrderId: args.razorpayOrderId,
      amount: args.amount,
      currency: args.currency,
      credits: args.credits,
      status: 'created',
      createdAt: timestamp,
      updatedAt: timestamp,
    })
  },
})

// Idempotent: verifying the same payment twice only credits once.
export const applyPayment = internalMutation({
  args: {
    razorpayOrderId: v.string(),
    razorpayPaymentId: v.string(),
  },
  handler: async (ctx, args) => {
    const payment = await ctx.db
      .query('payments')
      .withIndex('by_order', (q) =>
        q.eq('razorpayOrderId', args.razorpayOrderId),
      )
      .unique()

    if (!payment) {
      throw new Error('Payment order not found')
    }
    if (payment.status === 'paid') {
      return false
    }

    await ctx.db.patch(payment._id, {
      status: 'paid',
      razorpayPaymentId: args.razorpayPaymentId,
      failureReason: undefined,
      updatedAt: now(),
    })

    await adjustCredits(ctx, {
      workspaceId: payment.workspaceId,
      delta: payment.credits,
      reason: 'purchase',
      paymentId: payment._id,
      userId: payment.userId,
    })

    return true
  },
})

export const markFailed = internalMutation({
  args: {
    razorpayOrderId: v.string(),
    reason: v.string(),
  },
  handler: async (ctx, args) => {
    const payment = await ctx.db
      .query('payments')
      .withIndex('by_order', (q) =>
        q.eq('razorpayOrderId', args.razorpayOrderId),
      )
      .unique()

    if (!payment || payment.status === 'paid') return

    await ctx.db.patch(payment._id, {
      status: 'failed',
      failureReason: args.reason,
      updatedAt: now(),
    })
  },
})

export const consumeReportCredit = internalMutation({
  args: {
    workspaceId: v.id('workspaces'),
    userId: v.id('users'),
    credits: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    await adjustCredits(ctx, {
      workspaceId: args.workspaceId,
      delta: -(args.credits ?? 1),
      reason: 'report',
      userId: args.userId,
    })
  },
})

export const refundReportCredit = internalMutation({
  args: {
    workspaceId: v.id('workspaces'),
    userId: v.id('users'),
    credits: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    await adjustCredits(ctx, {
      workspaceId: args.workspaceId,
      delta: args.credits ?? 1,
      reason: 'refund',
      userId: args.userId,
    })
  },
})
