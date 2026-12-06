'use node'

import { v } from 'convex/values'
import { defaultChunker } from '@convex-dev/rag'
import { internalAction } from './_generated/server'
import { internal } from './_generated/api'
import { rag, workspaceNamespace } from './rag'
import { defaultExtractorRegistry } from './lib/extractors'

export const processDocument = internalAction({
  args: { documentId: v.id('documents') },
  handler: async (ctx, args) => {
    const document = await ctx.runQuery(internal.documents.internalGet, {
      documentId: args.documentId,
    })
    if (!document) return null

    try {
      if (!document.storageId) {
        throw new Error('Document has no stored file')
      }

      const blob = await ctx.storage.get(document.storageId)
      if (!blob) {
        throw new Error('Uploaded file was not found in storage')
      }

      const text = (
        await defaultExtractorRegistry.extract(
          blob,
          document.mimeType,
          document.filename,
        )
      ).trim()

      if (!text) {
        throw new Error('No text could be extracted from this file')
      }

      const chunks = defaultChunker(text)

      // Index into the workspace RAG namespace. Reusing the document uuid as
      // the key means re-processing replaces the previous entry atomically.
      const { entryId } = await rag.add(ctx, {
        namespace: workspaceNamespace(document.workspaceId),
        key: document.uuid,
        title: document.filename,
        chunks,
      })

      await ctx.runMutation(internal.documents.internalSetStatus, {
        documentId: args.documentId,
        status: 'ready',
        ragEntryId: entryId,
        extractedTextPreview: text.slice(0, 500),
      })
    } catch (error) {
      await ctx.runMutation(internal.documents.internalSetStatus, {
        documentId: args.documentId,
        status: 'failed',
        statusReason:
          error instanceof Error ? error.message : 'Document processing failed',
      })
    }

    return null
  },
})
