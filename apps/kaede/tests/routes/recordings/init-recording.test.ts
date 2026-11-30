import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { resetRuntimeConfigForTests } from '../../../src/config/runtime.js'
import { initRecordingResponseSchema } from '../../../src/schemas/recordings.js'
import { createApp } from '../../../src/server.js'
import { createDb } from '../../../src/services/db/client.js'
import { resetDatabase } from '../../db/helpers.js'
import { createRecordingFixture } from '../../fixtures/recordings.js'

const db = createDb()
let app: ReturnType<typeof createApp>

const authHeaders = {
  authorization: 'Bearer shared-token',
}

describe('POST /api/recordings/init', () => {
  beforeEach(async () => {
    process.env.KAEDE_API_SHARED_TOKEN = 'shared-token'
    resetRuntimeConfigForTests()
    app = createApp()
    await resetDatabase(db)
  })

  afterAll(async () => {
    await db.destroy()
    Reflect.deleteProperty(process.env, 'KAEDE_API_SHARED_TOKEN')
    resetRuntimeConfigForTests()
  })

  it('recording を作成しアップロード URL を返す', async () => {
    const { floorId, organizationId, pedestrianId } = await createRecordingFixture(db)

    const response = await app.request('/api/recordings/init', {
      method: 'POST',
      headers: {
        ...authHeaders,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        pedestrian_id: pedestrianId,
        floor_id: floorId,
        upload_targets: ['acce', 'gyro', 'wifi'],
      }),
    })

    expect(response.status).toBe(201)

    const raw = await response.json()
    const body = initRecordingResponseSchema.parse(raw)

    expect(body.recording_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    )
    expect(body.organization_id).toBe(organizationId)
    expect(body.upload_status).toBe('accepted')
    expect(body.upload_urls).toEqual({
      acce: expect.stringContaining(
        `/organizations/${organizationId}/recordings/${body.recording_id}/raw/acce.csv`
      ),
      gyro: expect.stringContaining(
        `/organizations/${organizationId}/recordings/${body.recording_id}/raw/gyro.csv`
      ),
      metadata: expect.stringContaining(
        `/organizations/${organizationId}/recordings/${body.recording_id}/raw/metadata.json`
      ),
      wifi: expect.stringContaining(
        `/organizations/${organizationId}/recordings/${body.recording_id}/raw/wifi.csv`
      ),
    })
    expect(body.upload_urls.pressure).toBeUndefined()
    expect(Date.parse(body.expires_at)).not.toBeNaN()

    const created = await db
      .selectFrom('recordings')
      .selectAll()
      .where('id', '=', body.recording_id)
      .executeTakeFirst()

    expect(created).toBeDefined()
    expect(created?.pedestrian_id).toBe(pedestrianId)
    expect(created?.floor_id).toBe(floorId)
    expect(created?.organization_id).toBe(organizationId)
    expect(created?.upload_status).toBe('accepted')
    expect(created?.upload_targets).toEqual(['acce', 'gyro', 'wifi', 'metadata'])
    expect(created?.constraints).toEqual([])
  })

  it('身長を記録に固定し、上書きを解除した後の記録では基準値に戻る', async () => {
    const { floorId, organizationId, pedestrianId, recordingId } = await createRecordingFixture(db)
    const user = await db
      .insertInto('users')
      .values({
        email: 'pedestrian@example.com',
        display_name: 'Pedestrian',
        global_role: 'none',
        status: 'active',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await db
      .insertInto('user_profiles')
      .values({ user_id: user.id, display_name: 'Pedestrian' })
      .execute()
    const membership = await db
      .insertInto('organization_memberships')
      .values({ organization_id: organizationId, user_id: user.id, role: 'member' })
      .returning('id')
      .executeTakeFirstOrThrow()
    await db
      .updateTable('pedestrians')
      .set({ user_id: user.id, membership_id: membership.id, height: 1.69 })
      .where('id', '=', pedestrianId)
      .execute()
    await db
      .insertInto('organization_member_profiles')
      .values({ membership_id: membership.id, height_meters: '1.810' })
      .execute()

    const start = async () => {
      const response = await app.request(`/api/organizations/${organizationId}/recordings/init`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          pedestrian_id: pedestrianId,
          floor_id: floorId,
          upload_targets: ['acce', 'gyro'],
        }),
      })
      expect(response.status).toBe(201)
      return initRecordingResponseSchema.parse(await response.json()).recording_id
    }
    const first = await start()
    await db
      .updateTable('organization_member_profiles')
      .set({ height_meters: null })
      .where('membership_id', '=', membership.id)
      .execute()
    const second = await start()

    const snapshots = await db
      .selectFrom('recordings')
      .select(['id', 'pedestrian_height_meters', 'pedestrian_height_source'])
      .where('id', 'in', [recordingId, first, second])
      .execute()
    expect(snapshots).toHaveLength(3)
    expect(snapshots).toEqual(
      expect.arrayContaining([
        { id: recordingId, pedestrian_height_meters: null, pedestrian_height_source: null },
        { id: first, pedestrian_height_meters: 1.81, pedestrian_height_source: 'member_profile' },
        { id: second, pedestrian_height_meters: 1.69, pedestrian_height_source: 'pedestrian' },
      ])
    )
  })

  it('指定された constraints を recording に保存する', async () => {
    const { floorId, pedestrianId } = await createRecordingFixture(db)
    const constraints = [{ seq: 0, point_type: 'start', x: 120, y: 300, direction: 90 }]

    const response = await app.request('/api/recordings/init', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        pedestrian_id: pedestrianId,
        floor_id: floorId,
        upload_targets: ['acce', 'gyro'],
        constraints,
      }),
    })

    expect(response.status).toBe(201)
    const body = initRecordingResponseSchema.parse(await response.json())
    const created = await db
      .selectFrom('recordings')
      .select(['constraints'])
      .where('id', '=', body.recording_id)
      .executeTakeFirstOrThrow()

    expect(created.constraints).toEqual(constraints)
  })

  it('constraints が null なら 400 を返す', async () => {
    const { floorId, pedestrianId } = await createRecordingFixture(db)

    const response = await app.request('/api/recordings/init', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        pedestrian_id: pedestrianId,
        floor_id: floorId,
        upload_targets: ['acce', 'gyro'],
        constraints: null,
      }),
    })

    expect(response.status).toBe(400)
  })

  it('存在しない pedestrian_id は 404 を返す', async () => {
    const { floorId } = await createRecordingFixture(db)

    const response = await app.request('/api/recordings/init', {
      method: 'POST',
      headers: {
        ...authHeaders,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        pedestrian_id: '11111111-1111-4111-8111-111111111111',
        floor_id: floorId,
        upload_targets: ['acce', 'gyro'],
      }),
    })

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({
      error_code: 'PEDESTRIAN_NOT_FOUND',
      error_message: 'pedestrian_id does not exist',
      details: {
        pedestrian_id: '11111111-1111-4111-8111-111111111111',
      },
    })
  })

  it('存在しない floor_id は 404 を返す', async () => {
    const { pedestrianId } = await createRecordingFixture(db)

    const response = await app.request('/api/recordings/init', {
      method: 'POST',
      headers: {
        ...authHeaders,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        pedestrian_id: pedestrianId,
        floor_id: '22222222-2222-4222-8222-222222222222',
        upload_targets: ['acce', 'gyro'],
      }),
    })

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({
      error_code: 'FLOOR_NOT_FOUND',
      error_message: 'floor_id does not exist',
      details: {
        floor_id: '22222222-2222-4222-8222-222222222222',
      },
    })
  })
})
