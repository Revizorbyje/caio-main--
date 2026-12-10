import {
  convertToModelMessages,
  pruneMessages,
  stepCountIs,
  streamText,
  tool,
} from 'ai'
import type { UIMessage } from 'ai'
import { z } from 'zod'
import { getAuthUserId } from '@convex-dev/auth/server'
import type { ActionCtx } from '../_generated/server'
import { internal } from '../_generated/api'
import type { Id } from '../_generated/dataModel'
import { rag, workspaceNamespace } from '../rag'
import { chatModel, modelSupportsTools } from './llm'
import {
  advisorSystemPrompt,
  formatBusinessMemory,
  untrusted,
} from '../prompts'
import { corsHeaders, isOriginAllowed } from './cors'

// Only the most recent messages are sent to the model. Older context comes
// from business memory and document search, not from replaying the chat.
const MAX_HISTORY_MESSAGES = 20
// Cap per model step. Also keeps OpenRouter's up-front cost reservation small.
const MAX_REPLY_TOKENS = 2000

export async function handleChatRequest(
  ctx: ActionCtx,
  request: Request,
): Promise<Response> {
  if (!isOriginAllowed(request.headers.get('Origin'))) {
    return new Response('Origin not allowed', { status: 403 })
  }

  const headers = corsHeaders(request)

  const userId = await getAuthUserId(ctx)
  if (!userId) {
    return new Response('Unauthorized', { status: 401, headers })
  }

  let body: {
    workspaceId: Id<'workspaces'>
    conversationId: Id<'conversations'>
    messages: Array<UIMessage>
  }
  try {
    body = (await request.json()) as typeof body
  } catch {
    return new Response('Invalid JSON body', { status: 400, headers })
  }

  if (
    !body.workspaceId ||
    !body.conversationId ||
    !Array.isArray(body.messages)
  ) {
    return new Response('Invalid chat request payload', {
      status: 400,
      headers,
    })
  }

  // Never trust the client's history: drop client-sent system messages, keep
  // only the latest turns, and make sure the window starts with a user message.
  const recent = body.messages
    .filter((message) => message.role !== 'system')
    .slice(-MAX_HISTORY_MESSAGES)
  const firstUser = recent.findIndex((message) => message.role === 'user')
  if (firstUser === -1) {
    return new Response('Invalid chat request payload', {
      status: 400,
      headers,
    })
  }
  const history = recent.slice(firstUser)

  const access = await ctx.runQuery(internal.guards.workspaceAccess, {
    workspaceId: body.workspaceId,
  })
  if (!access) {
    return new Response('Workspace access denied', { status: 403, headers })
  }

  const context = await ctx.runQuery(internal.guards.chatContext, {
    workspaceId: body.workspaceId,
  })
  if (!context) {
    return new Response('Workspace not found', { status: 404, headers })
  }

  // Monthly chat allowance for this workspace's plan.
  const usage = await ctx.runMutation(internal.chatUsage.consume, {
    workspaceId: body.workspaceId,
  })
  if (!usage.allowed) {
    return new Response('CHAT_LIMIT', { status: 429, headers })
  }

  const lastMessage = body.messages.at(-1)
  let userText = ''
  if (lastMessage?.role === 'user') {
    userText = lastMessage.parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n')
      .slice(0, 20_000)
    if (userText) {
      await ctx.runMutation(internal.conversations.internalAddMessage, {
        conversationId: body.conversationId,
        role: 'user',
        content: userText,
      })
    }
  }

  const namespace = workspaceNamespace(body.workspaceId)
  const citations: Array<{ documentTitle: string; excerpt: string }> = []

  // P1: moved up, because the upfront search now depends on it.
  const supportsTools = await modelSupportsTools()

  // P1: upfront search only for models WITHOUT tools. Tool-capable models call
  // searchDocuments themselves, so citations come only from real searches.
  let corpusContext = ''
  if (userText && !supportsTools) {
    try {
      const { text, results, entries } = await rag.search(ctx, {
        namespace,
        query: userText.slice(0, 1000),
        limit: 6,
        vectorScoreThreshold: 0.1,
      })
      corpusContext = text
      const titles = new Map(
        entries.map((entry) => [entry.entryId, entry.title ?? 'Document']),
      )
      for (const item of results) {
        citations.push({
          documentTitle: titles.get(item.entryId) ?? 'Document',
          excerpt: item.content
            .map((chunk) => chunk.text)
            .join('\n')
            .slice(0, 240),
        })
      }
    } catch {
      // Retrieval failures (e.g. empty namespace) never block the chat.
    }
  }

  const result = streamText({
    model: chatModel(),
    system: advisorSystemPrompt({
      workspaceName: context.workspace.name,
      businessMemory: formatBusinessMemory(context.profile, context.facts),
      corpusContext,
      hasTools: supportsTools,
    }),
    messages: pruneMessages({
      messages: await convertToModelMessages(history),
      toolCalls: 'before-last-message',
    }),
    maxOutputTokens: MAX_REPLY_TOKENS,
    stopWhen: stepCountIs(6),
    tools: supportsTools
      ? {
          searchDocuments: tool({
            description:
              "Semantic search over the company's uploaded documents. Use before answering questions about the business.",
            inputSchema: z.object({
              query: z.string().describe('What to look for in the documents'),
            }),
            execute: async ({ query }) => {
              const { text, results, entries } = await rag.search(ctx, {
                namespace,
                query: query.slice(0, 1000),
                limit: 6,
                vectorScoreThreshold: 0.1,
              })

              const titles = new Map(
                entries.map((entry) => [
                  entry.entryId,
                  entry.title ?? 'Document',
                ]),
              )
              for (const item of results) {
                citations.push({
                  documentTitle: titles.get(item.entryId) ?? 'Document',
                  excerpt: item.content
                    .map((chunk) => chunk.text)
                    .join('\n')
                    .slice(0, 240),
                })
              }

              return text
                ? untrusted(text)
                : 'No relevant document context found.'
            },
          }),
          saveMemoryFact: tool({
            description:
              'Record a durable fact, decision, goal, assumption, or preference about the business. Use conservatively for clear, lasting information only.',
            inputSchema: z.object({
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
            execute: async ({ type, fact, confidence }) => {
              // P1: same threshold the post-turn extractor already uses.
              if (confidence < 0.6)
                return 'Skipped: confidence too low to record.'
              await ctx.runMutation(internal.memory.internalRecordFact, {
                workspaceId: body.workspaceId,
                type,
                fact,
                confidence,
                sourceConversationId: body.conversationId,
              })
              return `Recorded ${type}: ${fact}`
            },
          }),
        }
      : undefined,
    onFinish: async ({ text }) => {
      if (!text) return
      const unique = [
        ...new Map(
          citations.map((c) => [`${c.documentTitle}:${c.excerpt}`, c]),
        ).values(),
      ].slice(0, 12)

      await ctx.runMutation(internal.conversations.internalAddMessage, {
        conversationId: body.conversationId,
        role: 'assistant',
        content: text,
        citations: unique,
      })

      if (!supportsTools && userText) {
        await ctx.scheduler.runAfter(0, internal.ai.extractMemoryFromExchange, {
          workspaceId: body.workspaceId,
          conversationId: body.conversationId,
          userText,
          assistantText: text,
        })
      }
    },
  })

  const response = result.toUIMessageStreamResponse({
    onError: (error) => {
      console.error('chat stream error', error)
      return error instanceof Error ? error.message : String(error)
    },
  })
  for (const [key, value] of Object.entries(headers)) {
    response.headers.set(key, value)
  }
  return response
}
