import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import {
  insertDataAsset,
  insertDataAssetObject,
  linkRecordingDataAsset,
} from '../../../src/services/data-assets/data-asset-repository.js'
import { db } from '../../../src/services/db/index.js'
import { cleanupEmptyRecordings } from '../../../src/services/recordings/cleanup.js'
import {
  findRecordingById,
  insertRecording,
  markRecordingUploadReady,
  touchAcceptedRecording,
} from '../../../src/services/recordings/index.js'
import { buildDataAssetObjectKey } from '../../../src/services/storage/presigned-url.js'
import { getS3Context } from '../../../src/services/storage/s3-client.js'
import { refreshUploadUrls } from '../../../src/usecases/recordings/refresh-upload-urls.js'
import { resetDatabase } from '../../db/helpers.js'
import { createRecordingFixture } from '../../fixtures/recordings.js'
import { createTrajectoryFixture } from '../../fixtures/trajectories.js'

const list = vi.spyOn(getS3Context().internalClient, 'send')
const empty = { KeyCount: 0, IsTruncated: false }
const day = 86400000
const now = new Date()
const old = async (assets = false, age = 61) => {
  const f = await createRecordingFixture(db)
  const date = new Date(now.getTime() - age * day)
  return insertRecording({
    organization_id: f.organizationId,
    floor_id: f.floorId,
    pedestrian_id: f.pedestrianId,
    upload_targets: assets ? ['metadata'] : ['acce', 'gyro'],
    created_at: date,
    updated_at: date,
  })
}

beforeEach(async () => {
  await resetDatabase(db)
  list.mockReset().mockResolvedValue(empty)
})
afterAll(async () => {
  list.mockRestore()
  await db.destroy()
})

it('候補表示と再実行で期限境界を保持し、旧形式と資産形式を削除する', async () => {
  const legacy = await old()
  const boundary = await old(false, 60)
  const assetRecording = await old(true)
  const { organization_id, id } = assetRecording
  const asset = await insertDataAsset({ organization_id, data_type: 'gyro', schema_version: '1' })
  await linkRecordingDataAsset({
    organization_id,
    data_type: 'gyro',
    recording_id: id,
    data_asset_id: asset.id,
  })
  await insertDataAssetObject({
    data_asset_id: asset.id,
    format: 'csv',
    content_type: 'text/csv',
    object_key: buildDataAssetObjectKey(organization_id, id, asset.id, 'csv'),
  })
  const counts = { [organization_id]: 1, [legacy.organization_id]: 1 }
  expect(await cleanupEmptyRecordings(false, now)).toMatchObject({ counts, errors: 0 })
  expect(await findRecordingById(id)).toBeDefined()
  expect(await cleanupEmptyRecordings(true, now)).toMatchObject({ counts, errors: 0 })
  expect(await db.selectFrom('data_assets').selectAll().execute()).toEqual([])
  expect(await findRecordingById(boundary.id)).toBeDefined()
  expect(await cleanupEmptyRecordings(true, now)).toMatchObject({ counts: {}, errors: 0 })
})

it('部分転送、照会エラー、曖昧な応答は残す', async () => {
  const recording = await old()
  list
    .mockResolvedValueOnce({ KeyCount: 1, IsTruncated: false, Contents: [{ Key: 'raw/acce.csv' }] })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({})
  for (const errors of [0, 1, 0])
    expect(await cleanupEmptyRecordings(true, now)).toMatchObject({ counts: {}, errors })
  expect(await findRecordingById(recording.id)).toBeDefined()
  expect(list.mock.calls[0][0].input.Prefix).toBe(
    `organizations/${recording.organization_id}/recordings/${recording.id}/`
  )
})

it('URL再発行で更新された収録を保護する', async () => {
  const row = await old()
  expect(
    (
      await refreshUploadUrls(
        { type: 'service_client', name: 'shared_token' },
        { recordingId: row.id },
        { targets: ['acce'] }
      )
    ).ok
  ).toBe(true)
  expect((await cleanupEmptyRecordings(true, now)).counts).toEqual({})
  expect(list).not.toHaveBeenCalled()
})

it('完了済み、失敗済み、参照済みを除外する', async () => {
  await createRecordingFixture(db, { uploadStatus: 'ready' })
  await createRecordingFixture(db, { uploadStatus: 'failed' })
  await createTrajectoryFixture(db, { recording: { uploadStatus: 'accepted' } })
  expect((await cleanupEmptyRecordings(true, new Date(now.getTime() + 61 * day))).counts).toEqual(
    {}
  )
  expect(list).not.toHaveBeenCalled()
})

it.each([touchAcceptedRecording, markRecordingUploadReady])(
  '削除中の競合更新は成功しない',
  async (update) => {
    const row = await old()
    let pending: Promise<unknown> | undefined
    list.mockImplementationOnce(() => {
      pending = update(row.id)
      return empty
    })
    expect((await cleanupEmptyRecordings(true, now)).counts).toEqual({ [row.organization_id]: 1 })
    expect(pending).toBeDefined()
    expect(await pending).toBeUndefined()
  }
)
