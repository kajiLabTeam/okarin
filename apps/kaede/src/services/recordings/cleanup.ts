import { sql } from 'kysely'
import { getStorageRuntimeConfig } from '../../config/runtime.js'
import { uploadTargetsSchema } from '../../schemas/common.js'
import { db } from '../db/index.js'
import { isRecordingStorageEmpty } from '../storage/object-store.js'
import { buildDataAssetObjectKey } from '../storage/presigned-url.js'

export const cleanupEmptyRecordings = async (execute: boolean, now = new Date()) => {
  const retention = 60 * 86400
  const grace = getStorageRuntimeConfig().recordingUploadUrlTtlSeconds + 86400
  const cutoff = new Date(now.getTime() - Math.max(retention, grace) * 1000)
  const eligible = sql<boolean>`upload_status = 'accepted' AND deleted_at IS NULL
    AND created_at < ${cutoff} AND updated_at < ${cutoff}`
  const candidates = await db.selectFrom('recordings').select('id').where(eligible).execute()
  const counts: Record<string, number> = {}
  let errors = 0
  for (const { id } of candidates) {
    try {
      const org = await db.transaction().execute(async (tx) => {
        const row = await tx
          .selectFrom('recordings')
          .select(['organization_id', 'upload_targets'])
          .where('id', '=', id)
          .where(eligible)
          .forUpdate()
          .skipLocked()
          .executeTakeFirst()
        if (!row) return
        if (
          (await tx
            .selectFrom('trajectories')
            .select('id')
            .where('recording_id', '=', id)
            .executeTakeFirst()) ||
          (await tx
            .selectFrom('positioning_analysis_run_items')
            .select('id')
            .where('recording_id', '=', id)
            .executeTakeFirst())
        )
          return

        const assets = await tx
          .selectFrom('recording_data_assets as link')
          .innerJoin('data_assets as asset', 'asset.id', 'link.data_asset_id')
          .leftJoin('data_asset_objects as obj', 'obj.data_asset_id', 'asset.id')
          .select([
            'asset.id',
            'asset.validation_status',
            'obj.object_role',
            'obj.object_key',
            'obj.format',
          ])
          .where('link.recording_id', '=', id)
          .forUpdate(['link', 'asset'])
          .execute()
        const ids = assets.map((a) => a.id)
        if (assets.length) {
          if (row.upload_targets.length !== 1 || row.upload_targets[0] !== 'metadata') return
          if (
            assets.some(
              (a) =>
                a.validation_status !== 'pending' ||
                a.object_role !== 'primary' ||
                !a.format ||
                a.object_key !== buildDataAssetObjectKey(row.organization_id, id, a.id, a.format)
            )
          )
            return
          if (
            await tx
              .selectFrom('recording_data_assets')
              .select('recording_id')
              .where('data_asset_id', 'in', ids)
              .where('recording_id', '!=', id)
              .executeTakeFirst()
          )
            return
        } else if (!uploadTargetsSchema.safeParse(row.upload_targets).success) return

        if (!(await isRecordingStorageEmpty(row.organization_id, id))) return
        if (execute) {
          await tx.deleteFrom('recordings').where('id', '=', id).execute()
          if (ids.length) await tx.deleteFrom('data_assets').where('id', 'in', ids).execute()
        }
        return row.organization_id
      })
      if (org) counts[org] = (counts[org] ?? 0) + 1
    } catch (error) {
      errors++
      console.error('Recording cleanup skipped', id, error)
    }
  }
  return { execute, cutoff, counts, errors }
}
