import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { Duration } from 'luxon'
import { z } from 'zod'
import { logger } from '../logger.js'
import type { CameraStatus, RingEvent } from '../ring/gateway.js'
import { UnsupportedError } from '../ring/gateway.js'
import { mapSettled, withTimeout } from '../util/async.js'
import { describeRange, formatLocal, resolveRange } from '../util/time.js'
import {
  collectEvents,
  DETECTION_INPUTS,
  errorResult,
  EVENT_TYPE_INPUTS,
  formatEvent,
  FRIENDLY_KIND,
  IMAGE_NOTICE,
  jsonResult,
  normaliseKinds,
  PROVENANCE_METADATA,
  resolveCameras,
  resolveOneCamera,
  toErrorResult,
  UserInputError,
  type ToolContext,
} from './context.js'
import { agentHasData, intelligenceTools } from './intelligence.js'

/* ------------------------------------------------------------------ */
/* Shared input schemas                                                */
/* ------------------------------------------------------------------ */

const name = z.string().trim().min(1).max(100)
const cameraField = name.describe('Camera name (case-insensitive, partial match allowed if unique) or numeric camera id')
const camerasField = z.array(name).max(50).describe('Several camera names or ids')
const locationField = name.describe('Location name or id')
const timeField = z.string().trim().min(1).max(64)
const eventTypes = z
  .array(z.enum(EVENT_TYPE_INPUTS))
  .max(10)
  .describe('Ring event types: motion, doorbell (ding), live_view (on_demand), alarm, …')
const detection = z
  .array(z.enum(DETECTION_INPUTS))
  .max(5)
  .describe("Filter by Ring's own computer-vision tag (requires a Ring plan with smart alerts; absent tags never match)")

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const

type Handler<A> = (args: A) => Promise<CallToolResult>

/** Wraps every handler with rate limiting, error translation and media purging. */
function guarded<A>(ctx: ToolContext, tool: string, opts: { media?: boolean | ((a: A) => number) }, fn: Handler<A>): Handler<A> {
  return async (args: A) => {
    try {
      ctx.limiter.take(1, 'Ring API calls')
      if (opts.media) {
        const cost = typeof opts.media === 'function' ? opts.media(args) : 1
        ctx.mediaLimiter.take(cost, 'camera media (snapshots/video)')
      }
      logger.debug(`tool ${tool}`)
      const res = await fn(args)
      if (opts.media) void ctx.media.purgeExpired()
      return res
    } catch (e) {
      return toErrorResult(e, tool)
    }
  }
}

function statusSummary(s: CameraStatus, zone: string) {
  return {
    camera: s.camera.name,
    cameraId: s.camera.id,
    location: s.camera.locationName,
    model: s.camera.model,
    online: s.online,
    health: s.health,
    healthReasons: s.healthReasons,
    battery: s.battery.present
      ? { percent: s.battery.levelPercent, low: s.battery.low, charging: s.battery.charging, category: s.battery.category, secondBatteryPercent: s.battery.secondLevelPercent }
      : null,
    power: s.power,
    signal: s.signal,
    firmware: s.firmware,
    lastHealthUpdateLocal: s.lastHealthUpdate ? formatLocal(s.lastHealthUpdate, zone) : null,
    snapshotsAvailable: s.online && !s.snapshotsBlocked,
  }
}

async function allStatuses(ctx: ToolContext, cams: Awaited<ReturnType<typeof resolveCameras>>) {
  const results = await mapSettled(cams, 4, (c) => ctx.gateway.getCameraStatus(c.id))
  const ok: CameraStatus[] = []
  const errors: Array<{ camera: string; error: string }> = []
  for (const r of results) {
    if (r.ok) ok.push(r.value)
    else {
      if (r.error.name === 'RingAuthError') throw r.error
      errors.push({ camera: r.item.name, error: r.error.message })
    }
  }
  return { ok, errors }
}

function imageContent(jpeg: Buffer) {
  return { type: 'image' as const, data: jpeg.toString('base64'), mimeType: 'image/jpeg' }
}

/* ------------------------------------------------------------------ */
/* Registration                                                        */
/* ------------------------------------------------------------------ */

export function registerTools(server: McpServer, ctx: ToolContext): string[] {
  const zone = ctx.config.timezone
  const registered: string[] = []
  const reg = (
    toolName: string,
    cfg: { title: string; description: string; inputSchema: Record<string, z.ZodType>; annotations: Record<string, boolean> },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handler: (args: any) => Promise<CallToolResult>,
  ) => {
    registered.push(toolName)
    // The SDK's generic overloads cannot infer through this helper; schemas are still validated at runtime by the SDK.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    server.registerTool(toolName, cfg as any, handler as any)
  }

  /* ---------------- list_locations ---------------- */
  reg(
    'list_locations',
    {
      title: 'List Ring locations',
      description: 'List the Ring locations (homes/properties) on the account, with camera counts.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    guarded(ctx, 'list_locations', {}, async () => {
      const locations = await ctx.gateway.listLocations()
      return jsonResult({ provenance: PROVENANCE_METADATA, count: locations.length, locations })
    }),
  )

  /* ---------------- list_cameras ---------------- */
  reg(
    'list_cameras',
    {
      title: 'List cameras and doorbells',
      description: 'Discover all Ring cameras and video doorbells, optionally for one location.',
      inputSchema: { location: locationField.optional() },
      annotations: READ_ONLY,
    },
    guarded(ctx, 'list_cameras', {}, async (a: { location?: string }) => {
      const cams = await resolveCameras(ctx, { location: a.location })
      return jsonResult({
        provenance: PROVENANCE_METADATA,
        count: cams.length,
        cameras: cams.map((c) => ({
          name: c.name,
          id: c.id,
          location: c.locationName,
          type: c.isDoorbell ? 'doorbell' : 'camera',
          model: c.model,
          batteryPowered: c.hasBattery,
          hasLight: c.hasLight,
          hasSiren: c.hasSiren,
        })),
      })
    }),
  )

  /* ---------------- get_camera_status ---------------- */
  reg(
    'get_camera_status',
    {
      title: 'Camera status and health',
      description:
        'Connectivity, battery level, signal strength, firmware and derived health for one camera, several cameras, or all cameras. Use filter="offline" or "low_battery" to answer "which cameras are offline / have low battery".',
      inputSchema: {
        camera: cameraField.optional(),
        cameras: camerasField.optional(),
        location: locationField.optional(),
        filter: z.enum(['all', 'offline', 'low_battery', 'degraded', 'issues']).default('all').optional(),
      },
      annotations: READ_ONLY,
    },
    guarded(ctx, 'get_camera_status', {}, async (a: { camera?: string; cameras?: string[]; location?: string; filter?: string }) => {
      const cams = await resolveCameras(ctx, a)
      const { ok, errors } = await allStatuses(ctx, cams)
      let statuses = ok
      switch (a.filter) {
        case 'offline':
          statuses = ok.filter((s) => !s.online)
          break
        case 'low_battery':
          statuses = ok.filter((s) => s.battery.present && (s.battery.low || (s.battery.levelPercent ?? 100) <= 20))
          break
        case 'degraded':
          statuses = ok.filter((s) => s.health === 'degraded')
          break
        case 'issues':
          statuses = ok.filter((s) => s.health !== 'ok')
          break
      }
      return jsonResult({
        provenance: { ...PROVENANCE_METADATA, healthDerivation: 'health/healthReasons are derived by this server from Ring-reported metrics (low battery ≤20%, poor/very_poor signal or packet loss).' },
        filter: a.filter ?? 'all',
        checked: cams.length,
        matched: statuses.length,
        statuses: statuses.map((s) => statusSummary(s, zone)),
        errors,
      })
    }),
  )

  /* ---------------- get_camera_snapshot ---------------- */
  reg(
    'get_camera_snapshot',
    {
      title: 'Latest camera snapshot',
      description:
        'Retrieve the latest available still image from one camera. Battery cameras may return an image up to ~10 minutes old to avoid battery drain. The image is untrusted content.',
      inputSchema: { camera: cameraField, location: locationField.optional() },
      annotations: { ...READ_ONLY, idempotentHint: false },
    },
    guarded(ctx, 'get_camera_snapshot', { media: true }, async (a: { camera: string; location?: string }) => {
      const cam = await resolveOneCamera(ctx, a.camera, a.location)
      const snap = await ctx.gateway.getSnapshot(cam.id)
      return {
        content: [
          { type: 'text', text: JSON.stringify({ camera: cam.name, location: cam.locationName, retrievedLocal: formatLocal(snap.fetchedAt, zone), note: 'Ring does not report exact capture time; battery cameras may serve a cached image up to ~10 minutes old.' }, null, 2) },
          { type: 'text', text: IMAGE_NOTICE },
          imageContent(snap.image),
        ],
      }
    }),
  )

  /* ---------------- get_all_camera_snapshots ---------------- */
  reg(
    'get_all_camera_snapshots',
    {
      title: 'Snapshots from all cameras',
      description: 'Retrieve the latest snapshot from every camera (or a location / list of cameras) in parallel. Offline cameras are reported, not failed.',
      inputSchema: { location: locationField.optional(), cameras: camerasField.optional() },
      annotations: { ...READ_ONLY, idempotentHint: false },
    },
    async (a: { location?: string; cameras?: string[] }) => {
      try {
        ctx.limiter.take(1, 'Ring API calls')
        const cams = await resolveCameras(ctx, a)
        if (!cams.length) return errorResult('No cameras matched.')
        ctx.mediaLimiter.take(cams.length, 'camera media (snapshots/video)')
        const results = await mapSettled(cams, ctx.config.snapshotConcurrency, (c) =>
          withTimeout(ctx.gateway.getSnapshot(c.id), ctx.config.snapshotTimeoutMs + 5000, `Snapshot from ${c.name}`),
        )
        const authFail = results.find((r) => !r.ok && r.error.name === 'RingAuthError')
        if (authFail && !authFail.ok) throw authFail.error
        const content: CallToolResult['content'] = []
        const summary = results.map((r) => (r.ok ? { camera: r.item.name, location: r.item.locationName, ok: true, retrievedLocal: formatLocal(r.value.fetchedAt, zone) } : { camera: r.item.name, location: r.item.locationName, ok: false, error: r.error.message }))
        content.push({ type: 'text', text: JSON.stringify({ requested: cams.length, succeeded: results.filter((r) => r.ok).length, cameras: summary }, null, 2) })
        content.push({ type: 'text', text: IMAGE_NOTICE })
        for (const r of results) {
          if (!r.ok) continue
          content.push({ type: 'text', text: `Image ${content.length - 1}: ${r.item.name} (${r.item.locationName})` })
          content.push(imageContent(r.value.image))
        }
        return { content }
      } catch (e) {
        return toErrorResult(e, 'get_all_camera_snapshots')
      }
    },
  )

  /* ---------------- get_live_view ---------------- */
  reg(
    'get_live_view',
    {
      title: 'Live view (short clip)',
      description: `Start a live stream from a camera, record a short clip (max ${ctx.config.maxLiveSeconds}s) to a private local file, and return evenly spaced frames for analysis. Wakes battery cameras and uses battery; the live view is logged in the Ring app's event history. Requires ffmpeg. The stream is never exposed over the network.`,
      inputSchema: {
        camera: cameraField,
        location: locationField.optional(),
        duration_seconds: z.number().int().min(2).max(ctx.config.maxLiveSeconds).default(Math.min(6, ctx.config.maxLiveSeconds)).optional(),
        frames: z.number().int().min(1).max(ctx.config.maxFrames).default(Math.min(4, ctx.config.maxFrames)).optional(),
      },
      annotations: { ...READ_ONLY, idempotentHint: false },
    },
    guarded(ctx, 'get_live_view', { media: () => 3 }, async (a: { camera: string; location?: string; duration_seconds?: number; frames?: number }) => {
      if (!ctx.config.enableLiveView) throw new UnsupportedError('Live view is disabled on this server (RING_MCP_ENABLE_LIVE_VIEW=false).')
      const cam = await resolveOneCamera(ctx, a.camera, a.location)
      const seconds = a.duration_seconds ?? Math.min(6, ctx.config.maxLiveSeconds)
      const dest = await ctx.media.newPath(`live-${cam.id}`, 'mp4')
      const startedAt = ctx.now()
      const file = await ctx.gateway.recordLiveClip(cam.id, seconds, dest)
      return framesResult(ctx, file.path, a.frames ?? 4, seconds, {
        camera: cam.name,
        location: cam.locationName,
        startedLocal: formatLocal(startedAt, zone),
        durationSeconds: seconds,
        localFile: file.path,
        bytes: file.bytes,
        note: 'Clip stored privately on this computer and auto-deleted after the retention period.',
      })
    }),
  )

  /* ---------------- get_recent_events ---------------- */
  reg(
    'get_recent_events',
    {
      title: 'Recent events',
      description: 'Recent motion, doorbell and other Ring events across selected or all cameras, newest first. Default look-back 24h.',
      inputSchema: {
        camera: cameraField.optional(),
        cameras: camerasField.optional(),
        location: locationField.optional(),
        event_types: eventTypes.optional(),
        detection: detection.optional(),
        since: timeField.default('24h').optional().describe('Look-back window, e.g. "1h", "12h", "3d", or a start time'),
        limit: z.number().int().min(1).max(100).default(20).optional(),
      },
      annotations: READ_ONLY,
    },
    guarded(ctx, 'get_recent_events', {}, async (a: EventsArgs & { limit?: number }) => eventsTool(ctx, { ...a, since: a.since ?? '24h' }, a.limit ?? 20, 'desc', Duration.fromObject({ hours: 24 }))),
  )

  /* ---------------- get_event_history ---------------- */
  reg(
    'get_event_history',
    {
      title: 'Event history in a time range',
      description: `Events between a start and end time. Times without an offset are interpreted in ${zone} (handles GMT/BST automatically). Accepts ISO-8601 ("2026-12-20T00:00"), "HH:mm" (today), "yesterday 22:00", "yesterday", or relative ("6h"). For "overnight" use start="yesterday 22:00", end="07:00". Use order="asc" for a chronological timeline.`,
      inputSchema: {
        start: timeField.describe('Range start'),
        end: timeField.optional().describe('Range end (default now)'),
        camera: cameraField.optional(),
        cameras: camerasField.optional(),
        location: locationField.optional(),
        event_types: eventTypes.optional(),
        detection: detection.optional(),
        order: z.enum(['asc', 'desc']).default('asc').optional(),
        limit: z.number().int().min(1).max(500).default(200).optional(),
      },
      annotations: READ_ONLY,
    },
    guarded(ctx, 'get_event_history', {}, async (a: EventsArgs & { limit?: number; order?: 'asc' | 'desc' }) => eventsTool(ctx, a, a.limit ?? 200, a.order ?? 'asc', Duration.fromObject({ hours: 24 }))),
  )

  /* ---------------- get_motion_events ---------------- */
  reg(
    'get_motion_events',
    {
      title: 'Motion events',
      description: 'Motion detections across selected or all cameras. Default look-back 1h. Optionally filter by Ring person/vehicle tags.',
      inputSchema: {
        camera: cameraField.optional(),
        cameras: camerasField.optional(),
        location: locationField.optional(),
        since: timeField.optional().describe('Look-back, e.g. "1h" (default), "30m", "1d"'),
        start: timeField.optional(),
        end: timeField.optional(),
        detection: detection.optional(),
        limit: z.number().int().min(1).max(200).default(50).optional(),
      },
      annotations: READ_ONLY,
    },
    guarded(ctx, 'get_motion_events', {}, async (a: EventsArgs & { limit?: number }) =>
      eventsTool(ctx, { ...a, since: a.start ? undefined : (a.since ?? '1h'), event_types: ['motion'] }, a.limit ?? 50, 'desc', Duration.fromObject({ hours: 1 })),
    ),
  )

  /* ---------------- get_event_recording ---------------- */
  reg(
    'get_event_recording',
    {
      title: 'Event recording',
      description:
        'Download the recording for a Ring event to a private local file and return evenly spaced frames for analysis. If event_id is omitted, uses the most recent event for the camera (optionally of event_type). Requires a Ring Protect / Ring Home subscription.',
      inputSchema: {
        camera: cameraField,
        location: locationField.optional(),
        event_id: z.string().regex(/^\d{1,30}$/).optional().describe('eventId from an events tool'),
        event_type: z.enum(EVENT_TYPE_INPUTS).optional(),
        frames: z.number().int().min(0).max(ctx.config.maxFrames).default(Math.min(4, ctx.config.maxFrames)).optional(),
      },
      annotations: READ_ONLY,
    },
    guarded(ctx, 'get_event_recording', { media: () => 2 }, async (a: { camera: string; location?: string; event_id?: string; event_type?: string; frames?: number }) => {
      if (!ctx.config.enableRecordings) throw new UnsupportedError('Recording retrieval is disabled on this server (RING_MCP_ENABLE_RECORDINGS=false).')
      const cam = await resolveOneCamera(ctx, a.camera, a.location)
      let event: RingEvent | undefined
      const kinds = normaliseKinds(a.event_type ? [a.event_type] : undefined)
      if (a.event_id) {
        const range = resolveRange({ since: '90d' }, zone, Duration.fromObject({ days: 90 }), ctx.now())
        const found = await collectEvents(ctx, { cameras: [cam], range, maxEvents: 2000, maxPagesPerTarget: 20 })
        event = found.events.find((e) => e.id === a.event_id)
      } else {
        const range = resolveRange({ since: '30d' }, zone, Duration.fromObject({ days: 30 }), ctx.now())
        const found = await collectEvents(ctx, { cameras: [cam], range, kinds, maxEvents: 1, maxPagesPerTarget: 3 })
        event = found.events[0]
        if (!event) throw new UserInputError(`No ${a.event_type ?? ''} events found for ${cam.name} in the last 30 days.`)
      }
      const eventId = event?.id ?? (a.event_id as string)
      const dest = await ctx.media.newPath(`rec-${cam.id}`, 'mp4')
      const file = await ctx.gateway.downloadRecording(cam.id, eventId, dest, ctx.config.maxRecordingBytes)
      const meta = {
        provenance: PROVENANCE_METADATA,
        event: event ? formatEvent(event, zone) : { eventId, camera: cam.name, note: 'Event metadata not found in recent history' },
        localFile: file.path,
        bytes: file.bytes,
        note: 'Recording stored privately on this computer and auto-deleted after the retention period. No shareable link is created.',
      }
      if ((a.frames ?? 4) === 0) return jsonResult(meta)
      return framesResult(ctx, file.path, a.frames ?? 4, event?.durationSeconds ?? null, meta)
    }),
  )

  /* ---------------- get_security_summary ---------------- */
  reg(
    'get_security_summary',
    {
      title: 'Security summary',
      description:
        'Consolidated overview: camera connectivity/battery issues, event counts by camera and type, Ring person/vehicle tags, and a chronological timeline for the period (default last 24h, e.g. since="12h" or start="00:00", end="06:00").',
      inputSchema: {
        location: locationField.optional(),
        since: timeField.optional(),
        start: timeField.optional(),
        end: timeField.optional(),
        timeline_limit: z.number().int().min(0).max(200).default(50).optional(),
      },
      annotations: READ_ONLY,
    },
    guarded(ctx, 'get_security_summary', {}, async (a: { location?: string; since?: string; start?: string; end?: string; timeline_limit?: number }) => {
      const cams = await resolveCameras(ctx, { location: a.location })
      const range = resolveRange({ since: a.since, start: a.start, end: a.end }, zone, Duration.fromObject({ hours: 24 }), ctx.now())
      const [{ ok, errors }, ev] = await Promise.all([allStatuses(ctx, cams), collectEvents(ctx, { cameras: cams, range, maxEvents: 1000 })])
      const byCamera: Record<string, Record<string, number>> = {}
      const byType: Record<string, number> = {}
      let person = 0
      let vehicle = 0
      for (const e of ev.events) {
        const t = FRIENDLY_KIND[e.kind] ?? e.kind
        byType[t] = (byType[t] ?? 0) + 1
        byCamera[e.cameraName] ??= {}
        byCamera[e.cameraName]![t] = (byCamera[e.cameraName]![t] ?? 0) + 1
        if (e.ringPersonDetected === true || /human|person/i.test(e.ringDetectionType ?? '')) person++
        if (/vehicle|car/i.test(e.ringDetectionType ?? '')) vehicle++
      }
      const timeline = [...ev.events].reverse().slice(-(a.timeline_limit ?? 50)).map((e) => formatEvent(e, zone))
      return jsonResult({
        provenance: { ...PROVENANCE_METADATA, interpretation: 'This summary contains only Ring metadata and server-derived counts. It contains no AI image analysis.' },
        period: describeRange(range, zone),
        cameras: {
          total: cams.length,
          online: ok.filter((s) => s.online).length,
          offline: ok.filter((s) => !s.online).map((s) => s.camera.name),
          lowBattery: ok.filter((s) => s.battery.present && (s.battery.low || (s.battery.levelPercent ?? 100) <= 20)).map((s) => ({ camera: s.camera.name, percent: s.battery.levelPercent })),
          degraded: ok.filter((s) => s.health === 'degraded').map((s) => ({ camera: s.camera.name, reasons: s.healthReasons })),
          statusErrors: errors,
        },
        activity: {
          totalEvents: ev.events.length,
          byType,
          byCamera,
          ringTaggedPersonEvents: person,
          ringTaggedVehicleEvents: vehicle,
          mostRecent: ev.events[0] ? formatEvent(ev.events[0], zone) : null,
        },
        timeline: { order: 'chronological', shown: timeline.length, events: timeline },
        truncated: ev.truncated,
        warnings: ev.warnings,
      })
    }),
  )

  /* ---------------- get_camera_settings ---------------- */
  reg(
    'get_camera_settings',
    {
      title: 'Camera settings (read-only)',
      description: 'Retrieve current device settings (motion detection, sensitivity, recording, power mode, light/chime settings). Read-only: this server cannot change settings.',
      inputSchema: { camera: cameraField, location: locationField.optional() },
      annotations: READ_ONLY,
    },
    guarded(ctx, 'get_camera_settings', {}, async (a: { camera: string; location?: string }) => {
      const cam = await resolveOneCamera(ctx, a.camera, a.location)
      const s = await ctx.gateway.getCameraSettings(cam.id)
      return jsonResult({ provenance: PROVENANCE_METADATA, camera: s.camera.name, location: s.camera.locationName, settings: s.settings, note: 'Sensitive fields (owner details, network names, URLs, identifiers) are removed.' })
    }),
  )

  // Only offered once the background agent has collected something.
  if (agentHasData(ctx)) {
    for (const t of intelligenceTools(ctx)) {
      reg(t.name, { title: t.name.replaceAll('_', ' '), description: t.description, inputSchema: t.shape as Record<string, z.ZodType>, annotations: { ...READ_ONLY, openWorldHint: false } }, guarded(ctx, t.name, {}, t.run))
    }
  }

  return registered
}

/* ------------------------------------------------------------------ */
/* Shared tool bodies                                                  */
/* ------------------------------------------------------------------ */

interface EventsArgs {
  camera?: string
  cameras?: string[]
  location?: string
  event_types?: string[]
  detection?: Array<(typeof DETECTION_INPUTS)[number]>
  since?: string
  start?: string
  end?: string
}

async function eventsTool(ctx: ToolContext, a: EventsArgs, limit: number, order: 'asc' | 'desc', defaultLookback: Duration): Promise<CallToolResult> {
  const zone = ctx.config.timezone
  const cams = await resolveCameras(ctx, a)
  const range = resolveRange({ since: a.since, start: a.start, end: a.end }, zone, defaultLookback, ctx.now())
  const kinds = normaliseKinds(a.event_types)
  const res = await collectEvents(ctx, { cameras: cams, range, kinds, detection: a.detection, maxEvents: limit })
  const events = order === 'asc' ? [...res.events].reverse() : res.events
  return jsonResult({
    provenance: PROVENANCE_METADATA,
    period: describeRange(range, zone),
    filters: {
      cameras: cams.map((c) => c.name),
      eventTypes: kinds ?? 'all',
      detection: a.detection ?? 'any',
    },
    order: order === 'asc' ? 'oldest first' : 'newest first',
    count: events.length,
    truncated: res.truncated,
    warnings: res.warnings,
    events: events.map((e) => formatEvent(e, zone)),
  })
}

async function framesResult(ctx: ToolContext, file: string, frames: number, duration: number | null, meta: Record<string, unknown>): Promise<CallToolResult> {
  const ffmpeg = await ctx.resolveFfmpeg(ctx.config.ffmpegPath)
  if (!ffmpeg) {
    return jsonResult({ ...meta, frames: [], framesNote: 'ffmpeg not found, so no frames could be extracted. Install ffmpeg or set RING_MCP_FFMPEG_PATH.' })
  }
  let extracted: Array<{ offsetSeconds: number; jpeg: Buffer }> = []
  let framesNote: string | undefined
  try {
    extracted = await ctx.extractFrames(ffmpeg, file, frames, duration)
  } catch (e) {
    framesNote = `Frame extraction failed: ${(e as Error).message}`
  }
  const content: CallToolResult['content'] = [
    { type: 'text', text: JSON.stringify({ ...meta, frameCount: extracted.length, frameOffsetsSeconds: extracted.map((f) => f.offsetSeconds), framesNote }, null, 2) },
  ]
  if (extracted.length) {
    content.push({ type: 'text', text: IMAGE_NOTICE })
    for (const f of extracted) {
      content.push({ type: 'text', text: `Frame at +${f.offsetSeconds}s` })
      content.push(imageContent(f.jpeg))
    }
  }
  return { content }
}
