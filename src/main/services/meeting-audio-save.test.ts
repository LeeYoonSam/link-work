import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { saveMeetingAudio, type SaveAudioDb } from './meeting-audio-save'

// 16kHz mono 16-bit WAV (samples개 0)
function wav(samples: number): ArrayBuffer {
  const buf = new ArrayBuffer(44 + samples * 2)
  const v = new DataView(buf)
  const str = (o: number, s: string): void => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i))
  }
  str(0, 'RIFF')
  v.setUint32(4, 36 + samples * 2, true)
  str(8, 'WAVE')
  str(12, 'fmt ')
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true)
  v.setUint16(22, 1, true)
  v.setUint32(24, 16000, true)
  v.setUint32(28, 32000, true)
  v.setUint16(32, 2, true)
  v.setUint16(34, 16, true)
  str(36, 'data')
  v.setUint32(40, samples * 2, true)
  return buf
}

let dir: string
let db: DatabaseSync

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'audio-save-'))
  db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE meetings (
      id INTEGER PRIMARY KEY, source TEXT, audio_path TEXT, audio_mime TEXT,
      duration_ms INTEGER, updated_at TEXT
    );
    INSERT INTO meetings (id, source) VALUES (1, 'mic+system'), (2, 'mic');
  `)
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const row = (id: number): Record<string, unknown> =>
  db.prepare('SELECT source, audio_path, audio_mime, duration_ms FROM meetings WHERE id = ?').get(id) as Record<
    string,
    unknown
  >
const save = (...args: Parameters<typeof saveMeetingAudio> extends [unknown, unknown, ...infer R] ? R : never) =>
  saveMeetingAudio(db as unknown as SaveAudioDb, dir, ...args)

describe('saveMeetingAudio', () => {
  it('원본(webm) 저장은 mic+system을 강등하지 않고, WAV 저장이 원본을 교체한다', async () => {
    await save(1, new Uint8Array([1, 2, 3]).buffer, { mime: 'audio/webm;codecs=opus', durationMs: 5000 })
    expect(row(1)).toMatchObject({ source: 'mic+system', audio_path: '1.webm', duration_ms: 5000 })
    expect(existsSync(join(dir, '1.webm'))).toBe(true)

    const energy = { hopMs: 100, left: [0.5], right: [0] }
    await save(1, wav(16000), { mime: 'audio/wav', durationMs: 999 }, energy)
    expect(row(1)).toMatchObject({ source: 'mic+system', audio_path: '1.wav', audio_mime: 'audio/wav', duration_ms: 1000 })
    expect(existsSync(join(dir, '1.webm'))).toBe(false)
    expect(JSON.parse(readFileSync(join(dir, '1.channels.json'), 'utf8'))).toEqual(energy)
  })

  it('WAV인데 채널 에너지가 없으면 mic+system을 mic으로 강등하고 이전 에너지 파일을 지운다', async () => {
    writeFileSync(join(dir, '1.channels.json'), '{}')
    await save(1, wav(1600), { mime: 'audio/wav', durationMs: 0 }, null)
    expect(row(1)).toMatchObject({ source: 'mic', duration_ms: 100 })
    expect(existsSync(join(dir, '1.channels.json'))).toBe(false)
  })

  it('원본 저장은 채널 에너지 파일을 건드리지 않는다', async () => {
    writeFileSync(join(dir, '2.channels.json'), '{"keep":1}')
    await save(2, new Uint8Array([1]).buffer, { mime: 'audio/webm', durationMs: 10 })
    expect(existsSync(join(dir, '2.channels.json'))).toBe(true)
  })

  it('없는 회의는 throw한다', async () => {
    await expect(save(99, wav(1), { mime: 'audio/wav', durationMs: 0 })).rejects.toThrow()
  })
})
