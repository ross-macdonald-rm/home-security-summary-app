import type { AgentConfig } from '../config.js'
import { clamp } from '../clock.js'
import type { AgentDb } from '../db.js'
import { ObservationSchema, type Observation, type VisionProvider, type VisionRequest } from './provider.js'

export const CLOUD_AI_SCOPE = 'cloud-ai'
export const RECORDINGS_SCOPE = 'recordings'

/** UK plates and similar letter-digit groups. The prompt forbids them; this catches a model that ignores it. */
const PLATE_RE = /\b(?:[A-Z]{2}\d{2}\s?[A-Z]{3}|[A-Z]\d{1,3}\s?[A-Z]{3}|[A-Z]{3}\d{1,3}[A-Z])\b/gi
/** Older plates with a space, capitals only: in lower case this is ordinary text such as "and 21s". */
const SPACED_PLATE_RE = /\b[A-Z]{3}\s\d{1,3}[A-Z]\b/g

/** Removes control characters, number plates and links from what a model wrote. */
export const cleanText = (s: string, max: number) =>
  // eslint-disable-next-line no-control-regex -- removing control characters is the point
  s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(PLATE_RE, '[plate removed]').replace(SPACED_PLATE_RE, '[plate removed]').replace(/https?:\/\/\S+/gi, '[link removed]').trim().slice(0, max)

/** Model output is untrusted (images can contain text aimed at it): validate, bound and strip it. */
export function cleanObservation(raw: unknown): Observation {
  const o = ObservationSchema.parse(raw)
  const text = cleanText
  const people = Math.round(clamp(o.people_count, 0, 50))
  // Small models sometimes count a person yet answer "unknown". Trust the count, with modest confidence.
  const contradicts = o.category === 'unknown' && people > 0
  return {
    category: contradicts ? 'person' : o.category,
    // A few still frames never justify certainty.
    confidence: clamp(o.confidence, 0, contradicts ? 0.6 : 0.9),
    people_count: people,
    vehicles: o.vehicles.slice(0, 5).map((v) => ({ type: text(v.type, 30), colour: text(v.colour, 20) })),
    behaviours: [...new Set(o.behaviours)].slice(0, 6),
    description: text(o.description, 500),
    uncertainty: text(o.uncertainty, 300),
  }
}

export type GateResult = { allowed: true } | { allowed: false; reason: string }

/** Every reason an image must not be sent, checked immediately before each call. */
export function aiGate(db: AgentDb, provider: VisionProvider, ai: AgentConfig['ai'], now: number): GateResult {
  if (!provider.local && !db.hasConsent(CLOUD_AI_SCOPE, provider.target)) return { allowed: false, reason: `no consent to send images to ${provider.target}` }
  const since = (ms: number) => db.get<{ n: number }>('SELECT count(*) AS n FROM ai_calls WHERE ts > ?', now - ms)?.n ?? 0
  if (since(3_600_000) >= ai.maxCallsPerHour) return { allowed: false, reason: 'hourly AI limit reached' }
  if (since(86_400_000) >= ai.maxCallsPerDay) return { allowed: false, reason: 'daily AI limit reached' }
  return { allowed: true }
}

export async function analyseFrames(db: AgentDb, provider: VisionProvider, ai: AgentConfig['ai'], eventId: string, req: VisionRequest, now: number): Promise<Observation | null> {
  const gate = aiGate(db, provider, ai, now)
  if (!gate.allowed) return null
  const record = (ok: boolean, inTok: number | null, outTok: number | null, error: string | null) =>
    db.run('INSERT INTO ai_calls (ts, provider, model, event_id, images, input_tokens, output_tokens, ok, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', now, provider.name, provider.model, eventId, req.frames.length, inTok, outTok, Number(ok), error)
  db.audit('agent', 'ai.request', `${provider.target}, ${req.frames.length} image(s), event ${eventId}, ${provider.local ? 'on this computer' : 'sent externally'}`, now)
  try {
    const r = await provider.analyse(req, ai.timeoutSeconds * 1000)
    const obs = cleanObservation(r.raw)
    record(true, r.inputTokens, r.outputTokens, null)
    return obs
  } catch (e) {
    record(false, null, null, (e as Error).message.slice(0, 200))
    throw e
  }
}
