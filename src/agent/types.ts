export const CATEGORIES = ['person', 'vehicle', 'animal', 'delivery', 'routine_household', 'environmental', 'unknown'] as const
export type Category = (typeof CATEGORIES)[number]

export const CATEGORY_LABELS: Record<Category, string> = {
  person: 'Person',
  vehicle: 'Vehicle',
  animal: 'Animal',
  delivery: 'Delivery',
  routine_household: 'Routine household activity',
  environmental: 'Environmental trigger',
  unknown: 'Unknown activity',
}

/** Where a category came from, from weakest to strongest. */
export type CategorySource = 'ring' | 'rule' | 'ai' | 'user'

export const LABELS = ['routine', 'unusual', 'review'] as const
export type Label = (typeof LABELS)[number]

/** Observable actions only. Nothing here describes who someone is or what they intend. */
export const BEHAVIOURS = [
  'passing_by',
  'approaching_door',
  'standing_or_waiting',
  'delivering_item',
  'near_parked_vehicle',
  'touching_parked_vehicle',
  'looking_into_vehicle',
  'trying_door_or_gate',
  'vehicle_arriving_or_leaving',
  'vehicle_stationary_engine_or_lights_on',
  'none_visible',
] as const
export type Behaviour = (typeof BEHAVIOURS)[number]

export interface ScoreComponent {
  key: string
  label: string
  points: number
  max: number
  why: string
}
export interface ScoreDetail {
  score: number
  components: ScoreComponent[]
  /** Adjustments applied after adding the components up. */
  adjustments: string[]
  learning: boolean
}

/** Ring event kinds that reflect something happening at the camera, rather than the owner opening the app. */
const ACTIVITY_KINDS = new Set(['motion', 'ding', 'alarm', 'door_activity', 'key_access', 'OFFLINE_MOTION'])
export const isActivity = (kind: string) => ACTIVITY_KINDS.has(kind)
