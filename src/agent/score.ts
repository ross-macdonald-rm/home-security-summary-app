import type { Baseline } from './baseline.js'
import { rarityFromShare } from './baseline.js'
import type { CameraRole, DEFAULT_WEIGHTS } from './config.js'
import { clamp, isOvernight, type Clock, type Overnight } from './clock.js'
import { CATEGORY_LABELS, type Behaviour, type Category, type CategorySource, type Label, type ScoreComponent, type ScoreDetail } from './types.js'

export interface ScoringInput {
  cameraId: number
  cameraName: string
  role: CameraRole
  sensitivity: number
  ts: number
  category: Category
  confidence: number
  categorySource: CategorySource
  behaviours: Behaviour[]
  label: Label | null
  /** Events on this camera during the hour before (and including) this one */
  eventsPastHour: number
  incidentSeconds: number
  incidentEvents: number
  /** Names of cameras in the incident, in order */
  incidentCameras: string[]
  /** Earlier nights in the past week with overnight activity of this category here */
  priorNights: number
  /** The user's past verdicts on similar events: same camera, category, part of day and day type */
  feedback: { routine: number; unusual: number }
}

export interface ScoringConfig {
  weights: Record<keyof typeof DEFAULT_WEIGHTS, number>
  reviewThreshold: number
  minBaselineDays: number
  learningCap: number
  overnight: Overnight
  prolongedMinutes: number
}

/** How strongly an observable action counts. Set by how directly it involves the property, not by presumed intent. */
const BEHAVIOUR_STRENGTH: Record<Behaviour, number> = {
  trying_door_or_gate: 1,
  looking_into_vehicle: 0.9,
  touching_parked_vehicle: 0.9,
  standing_or_waiting: 0.5,
  near_parked_vehicle: 0.4,
  vehicle_stationary_engine_or_lights_on: 0.4,
  approaching_door: 0.2,
  vehicle_arriving_or_leaving: 0.1,
  delivering_item: 0,
  passing_by: 0,
  none_visible: 0,
}

/** Wind or a fox at 3am is rare too, but matters less than a person. */
const CATEGORY_FACTOR: Record<Category, number> = { person: 1, vehicle: 0.85, unknown: 0.7, delivery: 0.6, animal: 0.4, environmental: 0.3, routine_household: 0.2 }

const pct = (x: number) => (x > 0 && x < 0.01 ? 'under 1%' : `${Math.round(x * 100)}%`)

export function behaviourText(b: Behaviour): string {
  return b.replaceAll('_', ' ')
}

/**
 * Deviation from normal, 0–100, with the reason for every point. This is not a probability
 * of crime, and nothing about a person's appearance is an input.
 */
export function scoreEvent(i: ScoringInput, baseline: Baseline, clock: Clock, c: ScoringConfig): ScoreDetail {
  const components: ScoreComponent[] = []
  // No event can be extreme in every respect, so 80% of the total weight already counts as 100.
  const scale = 125 / Math.max(Object.values(c.weights).reduce((a, b) => a + b, 0), 1)
  const tenth = (x: number) => Math.round(x * 10) / 10
  const add = (key: keyof ScoringConfig['weights'], label: string, fraction: number, why: string) =>
    components.push({ key, label, points: tenth(clamp(fraction) * c.weights[key] * scale), max: tenth(c.weights[key] * scale), why })

  const { hour } = clock.local(i.ts)
  const what = CATEGORY_LABELS[i.category].toLowerCase()
  const p = baseline.presence(i.cameraId, i.category, i.ts)
  const rarity = p.days ? rarityFromShare(p.share) : 0.5
  const overnight = isOvernight(hour, c.overnight)

  const small = overnight && (hour < 5 || hour >= 23) ? 1 : 0.7
  add('timeOfDay', 'Time of activity', overnight ? small * (0.4 + 0.6 * rarity) : 0, overnight ? `Overnight, at ${clock.time(i.ts)}` : `Daytime or evening, at ${clock.time(i.ts)}`)
  add(
    'rarity',
    'Historical rarity',
    rarity,
    p.days
      ? `${CATEGORY_LABELS[i.category]} seen around this time on ${p.matched} of ${p.days} comparable ${p.comparedWith}`
      : 'No history yet for this camera, so rarity is unknown',
  )

  const h = baseline.hourCountShare(i.cameraId, i.ts, i.eventsPastHour)
  add(
    'frequency',
    'Frequency',
    i.eventsPastHour >= 3 ? 1 - h.share / 0.2 : 0,
    `${i.eventsPastHour} event${i.eventsPastHour === 1 ? '' : 's'} in the past hour${i.eventsPastHour >= 3 ? `; this hour is that busy on ${pct(h.share)} of days` : ''}`,
  )

  const d = baseline.durationStats(i.cameraId)
  const prolonged = c.prolongedMinutes * 60
  const longFor = Math.max(d.p95, 60)
  const mins = i.incidentSeconds / 60
  add(
    'duration',
    'Duration',
    i.incidentSeconds >= prolonged ? 1 : i.incidentSeconds > longFor ? 0.3 + 0.7 * ((i.incidentSeconds - longFor) / Math.max(1, prolonged - longFor)) : 0,
    `Activity spanned ${mins < 1 ? 'under a minute' : `about ${Math.round(mins)} min`} (${i.incidentEvents} trigger${i.incidentEvents === 1 ? '' : 's'}); typical here is ${d.median < 60 ? 'under a minute' : `${Math.round(d.median / 60)} min`}`,
  )

  add('location', 'Location', i.sensitivity, `${i.cameraName} is ${i.role === 'outdoor' ? 'an outdoor camera' : i.role === 'window' ? 'an indoor camera facing out' : 'an indoor camera'} with sensitivity ${i.sensitivity}`)

  const cams = i.incidentCameras.length
  add('crossCamera', 'Across cameras', cams >= 2 ? (cams >= 3 ? 1 : 0.7) * (0.3 + 0.7 * rarity) : 0, cams >= 2 ? `Activity close together in time on ${i.incidentCameras.join(', ')} (not proof of the same person or vehicle)` : 'Seen on one camera only')

  add('repetition', 'Repetition', overnight ? i.priorNights / 3 : 0, overnight && i.priorNights ? `Similar overnight activity on ${i.priorNights} other night${i.priorNights === 1 ? '' : 's'} in the past week` : 'No repeated overnight activity')

  const strongest = [...i.behaviours].sort((a, b) => BEHAVIOUR_STRENGTH[b] - BEHAVIOUR_STRENGTH[a])[0]
  add('behaviour', 'Observable behaviour', strongest ? BEHAVIOUR_STRENGTH[strongest] : 0, strongest ? `Image analysis suggests: ${i.behaviours.map(behaviourText).join(', ')}` : 'Not assessed: no images were analysed')

  const adjustments: string[] = []
  let s = components.reduce((a, x) => a + x.points, 0)

  const factor = CATEGORY_FACTOR[i.category]
  if (factor < 1) {
    s *= factor
    adjustments.push(`×${factor} because the category is “${what}”`)
  }
  if (i.role === 'window') {
    s *= 0.6
    adjustments.push('×0.6 because this camera faces public space, where activity is expected')
  }
  const conf = 0.6 + 0.4 * i.confidence
  s *= conf
  adjustments.push(`×${conf.toFixed(2)} for classification confidence of ${pct(i.confidence)} (source: ${{ ring: 'Ring’s tag', rule: 'a rule', ai: 'image analysis', user: 'you' }[i.categorySource]})`)

  const { routine, unusual } = i.feedback
  if (routine || unusual) {
    const adj = Math.min(15, 6 * unusual) - Math.min(35, 10 * routine)
    s += adj
    adjustments.push(`${adj >= 0 ? '+' : '−'}${Math.abs(adj)} from your feedback on similar events (${routine} routine, ${unusual} unusual)`)
  }

  const observed = baseline.daysObserved(i.cameraId)
  const learning = observed < c.minBaselineDays
  if (learning && s > c.learningCap) s = c.learningCap
  if (learning) adjustments.push(`Still learning: ${observed} of ${c.minBaselineDays} days of history, so the score is capped at ${c.learningCap}`)

  // The user's own verdict on this very event always wins.
  if (i.label === 'routine') {
    s = Math.min(s, 10)
    adjustments.push('You marked this event as routine')
  } else if (i.label === 'unusual') {
    s = Math.max(s, c.reviewThreshold)
    adjustments.push('You marked this event as unusual')
  }
  return { score: Math.round(clamp(s, 0, 100)), components, adjustments, learning }
}
