import { v } from 'convex/values'
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
} from './_generated/server'
import type { MutationCtx } from './_generated/server'
import type { Id } from './_generated/dataModel'
import { internal } from './_generated/api'
import { rag } from './rag'
import type { EntryId } from '@convex-dev/rag'
import { now, uuid } from './lib/ids'
import { invalidateCurrentAudits } from './lib/audits'
import { defaultExtractorRegistry } from './lib/extractors'
import { requireWorkspaceRole } from './lib/rbac'
import { documentStatus } from './schema'

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024
export const MAX_DOCUMENTS_PER_WORKSPACE = 200

export const list = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, args) => {
    await requireWorkspaceRole(ctx, args.workspaceId, 'member')

    return await ctx.db
      .query('documents')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', args.workspaceId))
      .order('desc')
      .take(200)
  },
})

async function assertUnderDocumentLimit(
  ctx: MutationCtx,
  workspaceId: Id<'workspaces'>,
) {
  const existing = await ctx.db
    .query('documents')
    .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
    .take(MAX_DOCUMENTS_PER_WORKSPACE)
  if (existing.length >= MAX_DOCUMENTS_PER_WORKSPACE) {
    throw new Error(
      `Limit of ${MAX_DOCUMENTS_PER_WORKSPACE} documents per workspace reached`,
    )
  }
}

export const generateUploadUrl = mutation({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, args) => {
    await requireWorkspaceRole(ctx, args.workspaceId, 'admin')
    await assertUnderDocumentLimit(ctx, args.workspaceId)

    return await ctx.storage.generateUploadUrl()
  },
})

export const createUploadRecord = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    filename: v.string(),
    mimeType: v.string(),
    byteSize: v.number(),
    storageId: v.id('_storage'),
  },
  handler: async (ctx, args) => {
    const { user } = await requireWorkspaceRole(ctx, args.workspaceId, 'admin')
    await assertUnderDocumentLimit(ctx, args.workspaceId)

    const trimmedName = args.filename.trim()
    if (!trimmedName || trimmedName.length > 255) {
      throw new Error('Invalid filename')
    }
    if (!defaultExtractorRegistry.resolve(args.mimeType, trimmedName)) {
      throw new Error(
        `Unsupported file type "${args.mimeType}". Supported: PDF, DOCX, TXT, Markdown, CSV, JSON, HTML.`,
      )
    }
    if (args.byteSize <= 0 || args.byteSize > MAX_UPLOAD_BYTES) {
      throw new Error(
        `File size must be between 1 byte and ${MAX_UPLOAD_BYTES} bytes`,
      )
    }

    const stored = await ctx.db.system.get('_storage', args.storageId)
    if (!stored) {
      throw new Error('Uploaded file was not found in storage')
    }
    if (stored.size <= 0 || stored.size > MAX_UPLOAD_BYTES) {
      throw new Error(
        `Stored file size exceeds limit of ${MAX_UPLOAD_BYTES} bytes`,
      )
    }

    const timestamp = now()
    const documentId = await ctx.db.insert('documents', {
      uuid: uuid(),
      workspaceId: args.workspaceId,
      uploadedByUserId: user._id,
      filename: trimmedName,
      mimeType: args.mimeType,
      byteSize: stored.size,
      storageId: args.storageId,
      status: 'processing',
      createdAt: timestamp,
      updatedAt: timestamp,
    })

    await ctx.scheduler.runAfter(0, internal.ingest.processDocument, {
      documentId,
    })

    return documentId
  },
})

export const remove = mutation({
  args: { documentId: v.id('documents') },
  handler: async (ctx, args) => {
    const document = await ctx.db.get(args.documentId)
    if (!document) {
      return
    }
    await requireWorkspaceRole(ctx, document.workspaceId, 'admin')

    await deleteChunks(ctx, args.documentId)
    if (document.storageId) {
      await ctx.storage.delete(document.storageId)
    }
    if (document.ragEntryId) {
      // Removes the entry and its embeddings in the background via workpool.
      await rag.deleteAsync(ctx, { entryId: document.ragEntryId as EntryId })
    }
    await ctx.db.delete(args.documentId)
  },
})

// ---------------------------------------------------------------------------
// Internal pipeline functions (no client access; invoked by ingest actions).
// ---------------------------------------------------------------------------

export const internalGet = internalQuery({
  args: { documentId: v.id('documents') },
  handler: async (ctx, args) => {
    return await ctx.db.get(args.documentId)
  },
})

export const internalSetStatus = internalMutation({
  args: {
    documentId: v.id('documents'),
    status: documentStatus,
    statusReason: v.optional(v.string()),
    ragEntryId: v.optional(v.string()),
    extractedTextPreview: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const document = await ctx.db.get(args.documentId)
    if (!document) return

    await ctx.db.patch(args.documentId, {
      status: args.status,
      statusReason: args.statusReason,
      ragEntryId: args.ragEntryId,
      extractedTextPreview: args.extractedTextPreview,
      updatedAt: now(),
    })

    // A document becoming ready invalidates current audit versions.
    if (args.status === 'ready') {
      await invalidateCurrentAudits(ctx, document.workspaceId)
    }
  },
})

export const internalReplaceChunks = internalMutation({
  args: {
    documentId: v.id('documents'),
    chunks: v.array(v.string()),
  },
  handler: async (ctx, args) => {
    const document = await ctx.db.get(args.documentId)
    if (!document) return

    await deleteChunks(ctx, args.documentId)

    const timestamp = now()
    await Promise.all(
      args.chunks.map((text, chunkIndex) =>
        ctx.db.insert('documentChunks', {
          uuid: uuid(),
          workspaceId: document.workspaceId,
          documentId: args.documentId,
          chunkIndex,
          text,
          citationLabel: `${document.filename} #${chunkIndex + 1}`,
          createdAt: timestamp,
        }),
      ),
    )
  },
})

async function deleteChunks(ctx: MutationCtx, documentId: Id<'documents'>) {
  for (;;) {
    const batch = await ctx.db
      .query('documentChunks')
      .withIndex('by_document', (q) => q.eq('documentId', documentId))
      .take(500)
    if (batch.length === 0) break
    await Promise.all(batch.map((chunk) => ctx.db.delete(chunk._id)))
    if (batch.length < 500) break
  }
}
