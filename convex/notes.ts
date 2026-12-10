import { v } from 'convex/values'
import type { EntryId } from '@convex-dev/rag'
import {
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
} from './_generated/server'
import { internal } from './_generated/api'
import { rag, workspaceNamespace } from './rag'
import { now, uuid } from './lib/ids'
import { invalidateCurrentAudits } from './lib/audits'
import { requireWorkspaceRole } from './lib/rbac'
import { chunkText } from './lib/chunking'

const MAX_NOTE_CHARS = 100_000
const MAX_NOTE_TITLE_CHARS = 200
const MAX_NOTES_PER_WORKSPACE = 200
// Wait this long after a save before embedding, so rapid saves collapse into one.
const INDEX_DELAY_MS = 10_000

function assertNoteSize(title: string, content: string) {
  if (title.length > MAX_NOTE_TITLE_CHARS) {
    throw new Error(
      `Title is too long (max ${MAX_NOTE_TITLE_CHARS} characters)`,
    )
  }
  if (content.length > MAX_NOTE_CHARS) {
    throw new Error(`Document is too long (max ${MAX_NOTE_CHARS} characters)`)
  }
}

// Documents written on the platform (markdown, with images stored in Convex
// file storage). Saved notes are indexed into the workspace RAG namespace so
// the advisor and audits can use them like uploaded documents.

export const list = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, args) => {
    await requireWorkspaceRole(ctx, args.workspaceId, 'member')

    const notes = await ctx.db
      .query('notes')
      .withIndex('by_workspace_updated', (q) =>
        q.eq('workspaceId', args.workspaceId),
      )
      .order('desc')
      .take(200)

    // The editor loads content via `get`; the list stays light.
    return notes.map((note) => ({
      _id: note._id,
      title: note.title,
      updatedAt: note.updatedAt,
      indexedAt: note.indexedAt,
      preview: note.content.slice(0, 160),
    }))
  },
})

export const get = query({
  args: { noteId: v.id('notes') },
  handler: async (ctx, args) => {
    const note = await ctx.db.get(args.noteId)
    if (!note) return null
    await requireWorkspaceRole(ctx, note.workspaceId, 'member')
    return note
  },
})

export const create = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    title: v.string(),
    content: v.string(),
  },
  handler: async (ctx, args) => {
    const { user } = await requireWorkspaceRole(ctx, args.workspaceId, 'admin')

    assertNoteSize(args.title, args.content)
    const existing = await ctx.db
      .query('notes')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', args.workspaceId))
      .take(MAX_NOTES_PER_WORKSPACE)
    if (existing.length >= MAX_NOTES_PER_WORKSPACE) {
      throw new Error(
        `Limit of ${MAX_NOTES_PER_WORKSPACE} documents per workspace reached`,
      )
    }

    const timestamp = now()
    const noteId = await ctx.db.insert('notes', {
      uuid: uuid(),
      workspaceId: args.workspaceId,
      createdByUserId: user._id,
      title: args.title.trim() || 'Untitled document',
      content: args.content,
      createdAt: timestamp,
      updatedAt: timestamp,
    })

    await ctx.scheduler.runAfter(INDEX_DELAY_MS, internal.notes.indexNote, {
      noteId,
      version: timestamp,
    })

    return noteId
  },
})

export const update = mutation({
  args: {
    noteId: v.id('notes'),
    title: v.string(),
    content: v.string(),
  },
  handler: async (ctx, args) => {
    const note = await ctx.db.get(args.noteId)
    if (!note) throw new Error('Document not found')
    await requireWorkspaceRole(ctx, note.workspaceId, 'admin')

    assertNoteSize(args.title, args.content)

    const timestamp = now()
    await ctx.db.patch(args.noteId, {
      title: args.title.trim() || 'Untitled document',
      content: args.content,
      updatedAt: timestamp,
    })

    await ctx.scheduler.runAfter(INDEX_DELAY_MS, internal.notes.indexNote, {
      noteId: args.noteId,
      version: timestamp,
    })
  },
})

export const remove = mutation({
  args: { noteId: v.id('notes') },
  handler: async (ctx, args) => {
    const note = await ctx.db.get(args.noteId)
    if (!note) return
    await requireWorkspaceRole(ctx, note.workspaceId, 'admin')

    if (note.ragEntryId) {
      await rag.deleteAsync(ctx, { entryId: note.ragEntryId as EntryId })
    }
    await ctx.db.delete(args.noteId)
  },
})

// Images embedded in written documents live in Convex file storage; the
// editor inserts the resolved URL into the markdown.
export const generateImageUploadUrl = mutation({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, args) => {
    await requireWorkspaceRole(ctx, args.workspaceId, 'admin')

    return await ctx.storage.generateUploadUrl()
  },
})

export const resolveImageUrl = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    storageId: v.id('_storage'),
  },
  handler: async (ctx, args) => {
    await requireWorkspaceRole(ctx, args.workspaceId, 'admin')

    const url = await ctx.storage.getUrl(args.storageId)
    if (!url) throw new Error('Uploaded image was not found')
    return url
  },
})

export const internalGet = internalQuery({
  args: { noteId: v.id('notes') },
  handler: async (ctx, args) => {
    return await ctx.db.get(args.noteId)
  },
})

export const internalMarkIndexed = internalMutation({
  args: {
    noteId: v.id('notes'),
    ragEntryId: v.string(),
  },
  handler: async (ctx, args) => {
    const note = await ctx.db.get(args.noteId)
    if (!note) return
    await ctx.db.patch(args.noteId, {
      ragEntryId: args.ragEntryId,
      indexedAt: now(),
    })

    // New written content invalidates current audit versions, same as a
    // freshly processed upload.
    await invalidateCurrentAudits(ctx, note.workspaceId)
  },
})

export const indexNote = internalAction({
  args: { noteId: v.id('notes'), version: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const note = await ctx.runQuery(internal.notes.internalGet, {
      noteId: args.noteId,
    })
    if (!note) return null
    // A newer save scheduled its own run; let that one do the embedding.
    if (args.version !== undefined && note.updatedAt !== args.version)
      return null

    const text = `${note.title}\n\n${note.content}`.trim()
    if (!text) return null

    // Reusing the note uuid as the key replaces the previous entry atomically.
    const { entryId } = await rag.add(ctx, {
      namespace: workspaceNamespace(note.workspaceId),
      key: note.uuid,
      title: note.title,
      chunks: chunkText(text),
    })

    await ctx.runMutation(internal.notes.internalMarkIndexed, {
      noteId: args.noteId,
      ragEntryId: entryId,
    })

    return null
  },
})
