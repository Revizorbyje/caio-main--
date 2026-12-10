/// <reference types="vite/client" />
import { convexTest } from 'convex-test'
import { describe, expect, it } from 'vitest'
import { api, internal } from './_generated/api'
import schema from './schema'

const modules = import.meta.glob('./**/*.ts')

async function seedWorkspace(t: ReturnType<typeof convexTest>) {
  return await t.run(async (ctx) => {
    const ts = Date.now()
    const ownerId = await ctx.db.insert('users', {
      email: 'limits@example.com',
      createdAt: ts,
      updatedAt: ts,
    })
    const workspaceId = await ctx.db.insert('workspaces', {
      uuid: 'ws-limits',
      name: 'Limits WS',
      slug: 'ws-limits',
      ownerUserId: ownerId,
      createdAt: ts,
      updatedAt: ts,
    })
    await ctx.db.insert('memberships', {
      uuid: 'm-limits',
      workspaceId,
      userId: ownerId,
      role: 'owner',
      createdAt: ts,
      updatedAt: ts,
    })
    return { ownerId, workspaceId, ts }
  })
}

describe('P2 abuse and size limits', () => {
  it('caps workspaces at 3 per user and rejects invalid names', async () => {
    const t = convexTest(schema, modules)
    const userId = await t.run(async (ctx) => {
      const ts = Date.now()
      return await ctx.db.insert('users', {
        email: 'ws-cap@example.com',
        createdAt: ts,
        updatedAt: ts,
      })
    })
    const asUser = t.withIdentity({ subject: `${userId}|sess-ws` })

    await expect(
      asUser.mutation(api.workspaces.create, { name: '   ' }),
    ).rejects.toThrow('Workspace name must be 1-100 characters')

    await asUser.mutation(api.workspaces.create, { name: 'One' })
    await asUser.mutation(api.workspaces.create, { name: 'Two' })
    await asUser.mutation(api.workspaces.create, { name: 'Three' })

    await expect(
      asUser.mutation(api.workspaces.create, { name: 'Four' }),
    ).rejects.toThrow('WORKSPACE_LIMIT')
  })

  it('enforces note title and content size limits on create and update', async () => {
    const t = convexTest(schema, modules)
    const seed = await seedWorkspace(t)
    const asOwner = t.withIdentity({ subject: `${seed.ownerId}|sess-note` })

    const noteId = await t.run(async (ctx) => {
      return await ctx.db.insert('notes', {
        uuid: 'n-1',
        workspaceId: seed.workspaceId,
        createdByUserId: seed.ownerId,
        title: 'Initial',
        content: 'Initial body',
        createdAt: seed.ts,
        updatedAt: seed.ts,
      })
    })

    await expect(
      asOwner.mutation(api.notes.create, {
        workspaceId: seed.workspaceId,
        title: 't'.repeat(201),
        content: 'ok',
      }),
    ).rejects.toThrow('Title is too long')

    await expect(
      asOwner.mutation(api.notes.update, {
        noteId,
        title: 'ok',
        content: 'c'.repeat(100_001),
      }),
    ).rejects.toThrow('Document is too long')
  })

  it('allows only one concurrent auditLock at a time until released', async () => {
    const t = convexTest(schema, modules)
    const seed = await seedWorkspace(t)

    const first = await t.mutation(internal.auditLock.acquire, {
      workspaceId: seed.workspaceId,
    })
    const second = await t.mutation(internal.auditLock.acquire, {
      workspaceId: seed.workspaceId,
    })
    expect(first).toEqual({ acquired: true })
    expect(second).toEqual({ acquired: false })

    await t.mutation(internal.auditLock.release, {
      workspaceId: seed.workspaceId,
    })
    const third = await t.mutation(internal.auditLock.acquire, {
      workspaceId: seed.workspaceId,
    })
    expect(third).toEqual({ acquired: true })
  })

  it('counts open Razorpay orders in the last hour', async () => {
    const t = convexTest(schema, modules)
    const seed = await seedWorkspace(t)

    for (let i = 0; i < 5; i++) {
      await t.mutation(internal.billing.recordOrder, {
        workspaceId: seed.workspaceId,
        userId: seed.ownerId,
        razorpayOrderId: `ord_${i}`,
        amount: 79900,
        currency: 'INR',
        credits: 10,
      })
    }

    const openCount = await t.query(internal.billing.recentOpenOrders, {
      workspaceId: seed.workspaceId,
    })
    expect(openCount).toBe(5)
  })

  it('blocks uploads before storage URL generation and on record creation at 200 docs', async () => {
    const t = convexTest(schema, modules)
    const seed = await seedWorkspace(t)
    const asOwner = t.withIdentity({ subject: `${seed.ownerId}|sess-doc` })

    const extraStorageId = await t.run(async (ctx) => {
      for (let i = 0; i < 200; i++) {
        await ctx.db.insert('documents', {
          uuid: `doc-${i}`,
          workspaceId: seed.workspaceId,
          uploadedByUserId: seed.ownerId,
          filename: `doc-${i}.txt`,
          mimeType: 'text/plain',
          byteSize: 10,
          status: 'ready',
          createdAt: seed.ts,
          updatedAt: seed.ts,
        })
      }
      return await ctx.storage.store(
        new Blob(['extra'], { type: 'text/plain' }),
      )
    })

    await expect(
      asOwner.mutation(api.documents.generateUploadUrl, {
        workspaceId: seed.workspaceId,
      }),
    ).rejects.toThrow('Limit of 200 documents per workspace reached')

    await expect(
      asOwner.mutation(api.documents.createUploadRecord, {
        workspaceId: seed.workspaceId,
        filename: 'extra.txt',
        mimeType: 'text/plain',
        byteSize: 5,
        storageId: extraStorageId,
      }),
    ).rejects.toThrow('Limit of 200 documents per workspace reached')
  })
})
