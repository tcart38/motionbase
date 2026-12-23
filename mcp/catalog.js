import { z } from 'zod'

const count = z.number().int().nonnegative()
const confidence = z.number().min(0).max(1)
const range = { start_ms: count, end_ms: z.number().int().positive() }
const window = z.object({
  ...range,
  frames: z.boolean(),
  audio: z.boolean(),
  fps: z.number().positive(),
  pages: z.number().int().positive(),
  pagination_complete: z.boolean(),
  detail: z.boolean().optional(),
  frame_count: count.optional(),
})
const coverage = z.object({
  duration_ms: z.number().int().positive(),
  has_audio: z.boolean().nullable(),
  audio_status: z.enum(['absent', 'reviewed', 'silent', 'unsupported', 'unknown', 'incomplete', 'transcript']),
  source: z
    .enum(['cli', 'model', 'sampled'])
    .describe('Use model for self-reports. CLI requires observed tool events. sampled is accepted only when the claim said sampling_allowed.'),
  method: z.enum(['frames', 'video']).optional(),
  frame_count: count.optional(),
  status: z.enum(['complete', 'incomplete', 'unverifiable']),
  windows: z.array(window).max(5000),
  failures: z.array(z.string().max(250)).max(50).optional(),
  uncovered: z.array(z.object(range)).optional(),
  audio_uncovered: z.array(z.object(range)).optional(),
})
const moment = z.object({
  ...range,
  title: z.string().min(1).max(200),
  description: z.string().max(2000),
  sound_cue: z.string().max(2000).optional(),
  confidence,
  evidence: z.string().min(1).max(2000),
  tags: z
    .array(z.string())
    .max(30)
    .optional()
    .describe('Category/name labels, including proposed names awaiting approval'),
})
const cost = z.number().nonnegative()
const usage = z
  .object({
    input_tokens: count,
    cached_input_tokens: count,
    output_tokens: count,
    reasoning_tokens: count,
    total_tokens: count,
    retry_tokens: count,
    retries: count,
    unknown_attempts: count,
    elapsed_ms: count,
    estimated_cost_usd: cost,
    retry_cost_usd: cost,
  })
  .partial()

export const submission = {
  lease: z.string(),
  model: z.string().min(1).max(100),
  evidence: z.string().min(1).max(2000),
  outcome: z.enum(['done', 'review', 'failed']),
  watched_full_video: z.boolean(),
  dry_run: z.boolean(),
  preview_hash: z.string().optional().describe('Echo the checked preview hash on commit to reject changes'),
  ai_description: z
    .string()
    .max(2000)
    .optional()
    .describe('Plain English for search, separate from the source caption. Blank means omitted.'),
  filename: z.string().max(500).optional().describe('New file name without extension, following naming_rule from the claim. MotionBase cleans it and never replaces a name a person chose.'),
  tokens: count.optional(),
  cost_usd: cost.optional().describe('Reported cost only. Omit unknown metrics.'),
  usage: usage.optional(),
  reasoning_effort: z.string().optional(),
  prompt_version: z.string().optional(),
  methodology: z.string().optional(),
  failure_code: z.string().optional(),
  coverage: coverage.optional(),
  moments: z.array(moment).max(50).optional(),
  tags: z
    .array(
      z.object({
        category_id: z.number().int(),
        name: z.string().min(1).max(100),
        confidence,
        evidence: z.string().max(1000).optional(),
      }),
    )
    .max(60)
    .optional(),
}
