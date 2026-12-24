import { describe, expect, it, vi } from 'vitest'
import { Agent } from '../../src/agent/agent.js'
import { cleanNote, type NoteWriter } from '../../src/agent/ai/notes.js'
import { nightSummary } from '../../src/agent/night.js'
import { agentHarness, at } from '../helpers/agent.js'

const setup = async (writeNote: NoteWriter, ai = { notes: true }) => {
  const h = agentHarness(at('2026-12-21T06:30'), { days: 20, config: { ai } })
  const ids = ['2026-12-21T01:00', '2026-12-21T02:00'].map((t) => h.ring.add(2, at(t)))
  const evening = h.ring.add(2, at('2026-12-20T23:00'))
  for (const s of ['recordings', 'night-pictures']) h.db.grantConsent(s, 'ring', 'test')
  const agent = new Agent({ ...(h.agent as unknown as { d: ConstructorParameters<typeof Agent>[0] }).d, writeNote })
  const pass = async (steps = 60) => { for (let i = 0; i < steps; i++) { await agent.runDue(); h.clock.now += 30_000 } }
  await pass()
  const summary = () => nightSummary(h.db, agent.engine, h.config.value, h.clock.now)
  const notes = () => summary().pictures.map((p) => (p as { note?: string }).note)
  return { h, ids, evening, pass, notes, summary }
}

describe('notes under the night pictures', () => {
  it('writes one for each night picture, once, and shows it', async () => {
    const write = vi.fn<NoteWriter>(async () => 'The pictures appear to show a person at a front door.')
    const { notes, pass, h, evening } = await setup(write)
    expect(notes()).toEqual(['a person at a front door', 'a person at a front door'])
    expect(write).toHaveBeenCalledTimes(2)
    expect(write.mock.calls[0]?.[0]).toHaveLength(2)
    expect(write.mock.calls[0]?.[1]).toBe('01:00')
    await pass()
    expect(write).toHaveBeenCalledTimes(2)
    expect(h.db.observations(evening)).toEqual([])
  })
  it('never changes a category or a score', async () => {
    const facts = async (text: string) => {
      const { h, ids } = await setup(async () => text)
      return ids.map((id) => { const e = h.db.event(id); return [e?.category, e?.category_source, e?.score, e?.ai_at] })
    }
    expect(await facts('a person breaking into a house')).toEqual(await facts('nothing that explains the motion'))
  })
  it('writes nothing unless it is switched on, and hides notes when it is switched off', async () => {
    const write = vi.fn<NoteWriter>(async () => 'a car passing')
    await setup(write, { notes: false })
    expect(write).not.toHaveBeenCalled()
    const { h, notes } = await setup(write)
    h.config.value.ai.notes = false
    expect(notes()).toEqual([undefined, undefined])
  })
  it('writes a new note when the pictures are replaced', async () => {
    let n = 0
    const { h, ids, pass, notes } = await setup(async () => `a car, number ${++n}`)
    h.db.run('UPDATE events SET media_at = NULL WHERE id = ?', ids[0])
    await pass()
    expect(notes()).toEqual(['a car, number 3', 'a car, number 2'])
  })
  it('gives up on a picture after two failures and carries on', async () => {
    const { notes, summary } = await setup(async (_p, time) => { if (time === '01:00') throw new Error('timed out'); return 'a fox on the path' })
    expect(notes()).toEqual([undefined, 'a fox on the path'])
    expect(summary().pictures).toHaveLength(2)
  })
})

describe('cleaning a note', () => {
  it('keeps one plain sentence and drops what small models add', () => {
    expect(cleanNote('The pictures appear to show A person at a door. They seem to wait.')).toBe('a person at a door')
    expect(cleanNote('a white van drives past, looking出 no人员')).toBe('a white van drives past')
    expect(cleanNote('a car with plate AB12 CDE, see https://x.example/y')).toBe('a car with plate [plate removed], see [link removed]')
    expect(cleanNote(`a car ${'and another car '.repeat(20)}`).length).toBeLessThanOrEqual(400)
    expect(cleanNote('a white vehicle moving right, then a van passing left, with a blue light on a house')).toBe('a white vehicle moving, then a van passing, with a blue light on a house')
    expect(cleanNote('a car moving slowly across the road from right to left')).toBe('a car moving slowly across the road')
    expect(cleanNote('a person at the door to the right of a garage')).toBe('a person at the door to the right of a garage')
    expect(cleanNote('a white van passing, with blue lights flashing on a house')).toBe('a white van passing, with blue lights on a house')
    expect(cleanNote('a flashing blue light near a gate')).toBe('a blue light near a gate')
    for (const bad of [null, 5, {}, '', '  ', '出']) expect(cleanNote(bad)).toBe('')
  })
})
