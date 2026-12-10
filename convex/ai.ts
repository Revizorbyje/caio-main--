import { generateObject } from 'ai'
import { z } from 'zod'
import { ConvexError, v } from 'convex/values'
import { action, internalAction } from './_generated/server'
import type { ActionCtx } from './_generated/server'
import type { Doc, Id } from './_generated/dataModel'
import { internal } from './_generated/api'
import { rag, workspaceNamespace } from './rag'
import { chatModel } from './lib/llm'
import {
  AUDIT_TIERS,
  REQUIRED_AUDIT_SECTIONS,
  SECTION_PROBES,
  auditInstructions,
  formatBusinessMemory,
  untrusted,
} from './prompts'
import type { AuditTierId } from './prompts'

// Note: no zod .min()/.max() here — some OpenRouter upstreams (e.g. Bedrock)
// reject JSON Schema number bounds. Scores are clamped after generation.
const auditSchema = z.object({
  overallScore: z.number().describe('0-100'),
  consultingNeed: z
    .string()
    .describe(
      'Where hands-on expert consulting would most improve this business right now (2-4 sentences)',
    ),
  sectionScores: z.array(
    z.object({
      section: z.string(),
      score: z.number().describe('0-100'),
      rationale: z.string(),
    }),
  ),
  strengths: z.array(z.string()),
  weaknesses: z.array(z.string()),
  recommendations: z.array(z.string()),
  citations: z.array(
    z.object({
      documentTitle: z.string(),
      excerpt: z.string(),
    }),
  ),
})

export const runAudit = action({
  args: {
    workspaceId: v.id('workspaces'),
    auditId: v.optional(v.id('audits')),
  },
  handler: async (ctx, args): Promise<{ versionId: string }> => {
    const access = await ctx.runQuery(internal.guards.workspaceAccess, {
      workspaceId: args.workspaceId,
    })
    if (!access) {
      throw new Error('Workspace access denied')
    }
    if (access.role !== 'owner' && access.role !== 'admin') {
      throw new Error('Insufficient workspace permissions')
    }

    const context = await ctx.runQuery(internal.guards.chatContext, {
      workspaceId: args.workspaceId,
    })
    if (!context) {
      throw new Error('Workspace not found')
    }

    // The tier comes from the workspace record on the server, never from the
    // client, so a standard user can't request an enterprise report.
    const tierId: AuditTierId = context.workspace.plan ?? 'standard'
    const credits = AUDIT_TIERS[tierId].creditCost

    // One audit at a time per workspace, so a double-click can't charge twice.
    const lock = await ctx.runMutation(internal.auditLock.acquire, {
      workspaceId: args.workspaceId,
    })
    if (!lock.acquired) {
      throw new ConvexError('AUDIT_IN_PROGRESS')
    }

    try {
      // Credits are consumed up-front so concurrent runs can't overdraw;
      // refunded below if generation fails.
      await ctx.runMutation(internal.billing.consumeReportCredit, {
        workspaceId: args.workspaceId,
        userId: access.userId,
        credits,
      })

      try {
        return await generateAuditReport(
          ctx,
          args,
          context,
          access.userId,
          tierId,
        )
      } catch (error) {
        await ctx.runMutation(internal.billing.refundReportCredit, {
          workspaceId: args.workspaceId,
          userId: access.userId,
          credits,
        })
        throw error
      }
    } finally {
      // A failed release is harmless: the lock expires on its own.
      await ctx
        .runMutation(internal.auditLock.release, {
          workspaceId: args.workspaceId,
        })
        .catch(() => {})
    }
  },
})

async function generateAuditReport(
  ctx: ActionCtx,
  args: { workspaceId: Id<'workspaces'>; auditId?: Id<'audits'> },
  context: {
    workspace: Doc<'workspaces'>
    profile: Doc<'businessProfiles'> | null
    facts: Array<Doc<'memoryFacts'>>
  },
  userId: Id<'users'>,
  tierId: AuditTierId,
): Promise<{ versionId: string }> {
  const tier = AUDIT_TIERS[tierId]

  // One search per section, so every section (including Risk) gets evidence.
  const searches = await Promise.all(
    REQUIRED_AUDIT_SECTIONS.map((section) =>
      rag.search(ctx, {
        namespace: workspaceNamespace(args.workspaceId),
        query: SECTION_PROBES[section],
        limit: tier.searchLimit,
        vectorScoreThreshold: 0.2,
      }),
    ),
  )

  const titles = new Map<string, string>()
  const usedChunks = new Set<string>()
  const evidence: Array<string> = []

  searches.forEach(({ results, entries }, i) => {
    for (const e of entries) if (e.title) titles.set(e.entryId, e.title)

    let used = 0
    const parts: Array<string> = []
    for (const r of results) {
      const key = `${r.entryId}:${r.order}`
      if (usedChunks.has(key)) continue // already shown under an earlier section
      const room = tier.charsPerSection - used
      if (room <= 0) break
      const text = r.content
        .map((c) => c.text)
        .join('\n')
        .slice(0, room)
      usedChunks.add(key)
      used += text.length
      parts.push(`[${titles.get(r.entryId) ?? 'Untitled'}] ${text}`)
    }
    if (parts.length) {
      evidence.push(
        `## Evidence: ${REQUIRED_AUDIT_SECTIONS[i]}\n${parts.join('\n\n')}`,
      )
    }
  })

  const corpus = evidence.join('\n\n')
  const businessMemory = formatBusinessMemory(context.profile, context.facts)

  const { object } = await generateObject({
    model: chatModel(),
    schema: auditSchema,
    system: auditInstructions(context.workspace.name, tierId),
    maxOutputTokens: tier.maxOutputTokens,
    prompt: [
      'Business memory:',
      businessMemory || '(none recorded)',
      '',
      `Documents available: ${[...new Set(titles.values())].join(', ') || '(none)'}`,
      '',
      'Document corpus:',
      corpus ? untrusted(corpus) : '(no documents have been indexed yet)',
    ].join('\n'),
  })

  const clamp = (score: number) => Math.max(0, Math.min(100, score))

  const versionId = await ctx.runMutation(
    internal.audits.internalCreateVersion,
    {
      workspaceId: args.workspaceId,
      auditId: args.auditId,
      name: 'Business Audit',
      overallScore: clamp(object.overallScore),
      consultingNeed: object.consultingNeed,
      sectionScores: normalizeSections(object.sectionScores).map((section) => ({
        ...section,
        score: clamp(section.score),
      })),
      strengths: object.strengths,
      weaknesses: object.weaknesses,
      recommendations: object.recommendations,
      citations: object.citations,
      createdByUserId: userId,
    },
  )

  return { versionId }
}

// Guarantees the common factors (Revenue first) appear in every report, in a
// stable order, even if the model strays from the instructed section list.
function normalizeSections(
  sections: Array<{ section: string; score: number; rationale: string }>,
) {
  const remaining = [...sections]
  const ordered: typeof sections = []

  for (const required of REQUIRED_AUDIT_SECTIONS) {
    const index = remaining.findIndex(
      (candidate) =>
        candidate.section.trim().toLowerCase() === required.toLowerCase(),
    )
    if (index >= 0) {
      const [match] = remaining.splice(index, 1)
      ordered.push({ ...match, section: required })
    } else {
      ordered.push({
        section: required,
        score: 0,
        rationale:
          'Not enough evidence in the document corpus to assess this factor. Add relevant documents and re-run the audit.',
      })
    }
  }

  return [...ordered, ...remaining]
}

const memoryExtractionSchema = z.object({
  facts: z.array(
    z.object({
      type: z.enum([
        'company_fact',
        'decision',
        'goal',
        'assumption',
        'preference',
        'recurring_discussion',
      ]),
      fact: z.string(),
      confidence: z.number().describe('0 to 1'),
    }),
  ),
})

// Post-turn memory extraction for chat models that lack tool support.
// Scheduled from the /api/chat HTTP action after the response finishes.
export const extractMemoryFromExchange = internalAction({
  args: {
    workspaceId: v.id('workspaces'),
    conversationId: v.id('conversations'),
    userText: v.string(),
    assistantText: v.string(),
  },
  handler: async (ctx, args) => {
    const { object } = await generateObject({
      model: chatModel(),
      schema: memoryExtractionSchema,
      maxOutputTokens: 800,
      system: [
        'You extract durable business memory from a conversation exchange.',
        'Only record clear, lasting facts, decisions, goals, assumptions, or preferences ABOUT THE BUSINESS that the user stated or confirmed.',
        'Do NOT record questions, speculation, assistant suggestions the user did not confirm, or transient details.',
        'Return an empty list when nothing qualifies — that is the common case.',
      ].join('\n'),
      prompt: [
        'User message:',
        args.userText.slice(0, 4000),
        '',
        'Assistant reply:',
        args.assistantText.slice(0, 4000),
      ].join('\n'),
    })

    for (const candidate of object.facts.slice(0, 5)) {
      if (candidate.confidence < 0.6) continue
      await ctx.runMutation(internal.memory.internalRecordFact, {
        workspaceId: args.workspaceId,
        type: candidate.type,
        fact: candidate.fact,
        confidence: candidate.confidence,
        sourceConversationId: args.conversationId,
      })
    }

    return null
  },
})
