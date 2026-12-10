import type { Doc } from './_generated/dataModel'

export function formatBusinessMemory(
  profile: Doc<'businessProfiles'> | null,
  facts: Array<Doc<'memoryFacts'>>,
) {
  const lines: Array<string> = []

  if (profile) {
    if (profile.summary) lines.push(`Summary: ${profile.summary}`)
    if (profile.industry) lines.push(`Industry: ${profile.industry}`)
    if (profile.businessModel) lines.push(`Business model: ${profile.businessModel}`)
    if (profile.targetCustomers) lines.push(`Target customers: ${profile.targetCustomers}`)
    if (profile.goals.length) lines.push(`Goals: ${profile.goals.join('; ')}`)
    if (profile.constraints.length) lines.push(`Constraints: ${profile.constraints.join('; ')}`)
  }

  for (const fact of facts) {
    lines.push(`[${fact.type}] ${fact.fact}`)
  }

  return lines.join('\n')
}

export function advisorSystemPrompt(context: {
  workspaceName: string
  businessMemory: string
  corpusContext?: string
  hasTools: boolean
}) {
  const toolRules = context.hasTools
    ? [
        '- Use the searchDocuments tool to retrieve additional company context before answering substantive questions about the business. Cite which documents informed your answer.',
        '- When the user states a durable fact, decision, goal, assumption, or preference about the business, record it with the saveMemoryFact tool (be conservative; only clear, lasting facts).',
      ]
    : [
        '- Ground your answers in the "Retrieved document context" below and name the documents you relied on.',
      ]

  return [
    `You are CAIO, an AI Chief Intelligence Officer for ${context.workspaceName}.`,
    'You advise on strategy, operations, finance, and growth, grounded in the company\'s uploaded documents.',
    '',
    'Rules:',
    ...toolRules,
    '- If context is insufficient, say what is missing and ask for the document or detail needed.',
    '- Label general reasoning that is not grounded in company documents as such.',
    '- Be direct and practical. Prefer concrete recommendations over generic advice.',
    '',
    'Business memory:',
    context.businessMemory || 'No structured business memory has been recorded yet.',
    '',
    'Retrieved document context:',
    context.corpusContext || 'No relevant document context was retrieved for this message.',
  ].join('\n')
}

// Every generated report must contain exactly these factors, in this order.
// Revenue is the common factor deliberately present in all reports.
export const REQUIRED_AUDIT_SECTIONS = [
  'Revenue',
  'Strategy',
  'Finances',
  'Operations',
  'Marketing & Sales',
  'Product',
  'Risk',
] as const

export const SECTION_PROBES: Record<(typeof REQUIRED_AUDIT_SECTIONS)[number], string> = {
  Revenue: 'revenue model current revenue growth pricing customers paying',
  Strategy: 'business strategy market positioning competitors',
  Finances: 'financials costs budget cash flow burn runway',
  Operations: 'operations processes team hiring execution',
  'Marketing & Sales': 'marketing sales customer acquisition channels pipeline',
  Product: 'product roadmap features technology',
  Risk: 'risks threats dependencies compliance legal customer concentration',
}

// Audit tiers: plain config, no branching in the audit code.
// To add a tier, add one entry here.
export const AUDIT_TIERS = {
  standard: {
    creditCost: 1, // credits charged per report
    searchLimit: 8, // chunks fetched per section
    charsPerSection: 6_000, // evidence budget per section
    maxOutputTokens: 4_000, // cap on the AI's reply
    style:
      'Keep it concise: 3-5 strengths, 3-5 weaknesses, 3-5 recommendations, and a 1-2 sentence rationale per section.',
  },
  enterprise: {
    creditCost: 3,
    searchLimit: 16,
    charsPerSection: 12_000,
    maxOutputTokens: 8_000,
    style:
      'Be thorough: 5-8 strengths, 5-8 weaknesses, and 6-10 prioritized recommendations (each with the expected impact and the first concrete step). Write a detailed 3-5 sentence rationale per section that cites specific numbers and documents.',
  },
} as const

// Chat messages allowed per workspace per calendar month (UTC), by plan.
export const CHAT_LIMITS = {
  standard: { messagesPerMonth: 20 },
  enterprise: { messagesPerMonth: 150 },
} as const

export type AuditTierId = keyof typeof AUDIT_TIERS

export function auditInstructions(workspaceName: string, tier: AuditTierId) {
  return [
    `Run a rigorous business audit for ${workspaceName}.`,
    `Score the company overall (0-100) and per section (0-100). sectionScores MUST contain exactly these sections, in this order: ${REQUIRED_AUDIT_SECTIONS.join(', ')}.`,
    'The Revenue section is mandatory in every report: assess revenue model, current revenue, growth trajectory, and concentration risk.',
    'Base every finding on the supplied documents and business memory; cite the source documents.',
    'If the corpus lacks evidence for a section, score it conservatively and say what documents are missing in the rationale.',
    'Be specific: name numbers, dates, and documents rather than generic observations.',
    'In consultingNeed, write 2-4 sentences on where hands-on expert consulting would most improve this business right now, grounded in the weakest findings. Address the reader directly.',
    AUDIT_TIERS[tier].style,
  ].join('\n')
}
