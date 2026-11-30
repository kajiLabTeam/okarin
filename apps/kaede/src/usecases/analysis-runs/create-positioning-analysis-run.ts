import { createHash } from 'node:crypto'
import type { RequestActor } from '../../middleware/request-actor-context.js'
import type { Pipeline } from '../../schemas/pipelines.js'
import type { PositioningAnalysisRunRequest } from '../../schemas/positioning-analysis-runs.js'
import type { TrajectoryConstraints } from '../../schemas/trajectories.js'
import { trajectoryConstraintsSchema } from '../../schemas/trajectories.js'
import { insertOutboxJobs } from '../../services/analysis-runs/outbox-repository.js'
import {
  findPositioningRunByKey,
  findPositioningRunInOrganization,
  insertPositioningItems,
  insertPositioningRun,
  listPositioningItems,
} from '../../services/analysis-runs/positioning-analysis-run-repository.js'
import type { PositioningRunItem } from '../../services/analysis-runs/positioning-analysis-run-repository.js'
import { db } from '../../services/db/index.js'
import { findMapRevision } from '../../services/floor-maps/revisions.js'
import { resolvePipelineForExecution } from '../../services/nozomi/pipeline-availability.js'
import type { ResolvedPipelineRecording } from '../../services/nozomi/pipeline-availability.js'
import { NozomiPipelineError } from '../../services/nozomi/pipeline-client.js'
import {
  findRecordingAuthorizationByIdForOrganization,
  findRecordingByIdForOrganization,
} from '../../services/recordings/index.js'
import { putAnalysisGroundTruthCsv } from '../../services/storage/object-store.js'
import { buildAnalysisGroundTruthObjectKey } from '../../services/storage/presigned-url.js'
import { insertTrajectory } from '../../services/trajectories/index.js'
import { requireOrganizationManager, requireRecordingAccess } from '../authorization.js'

interface Failure {
  type: string
  status?: number
  message?: string
}
const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value))
    return value
      .map(canonicalize)
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonicalize(entry)])
    )
  return value
}
const digest = (body: PositioningAnalysisRunRequest) =>
  createHash('sha256')
    .update(JSON.stringify(canonicalize(body)))
    .digest('hex')
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const jsonSchemaTypeMatches = (value: unknown, type: string) => {
  if (type === 'null') return value === null
  if (type === 'boolean') return typeof value === 'boolean'
  if (type === 'string') return typeof value === 'string'
  if (type === 'object') return typeof value === 'object' && value !== null && !Array.isArray(value)
  if (type === 'array') return Array.isArray(value)
  if (type === 'integer') return Number.isInteger(value)
  if (type === 'number') return isFiniteNumber(value)
  return true
}

/** Validate the JSON Schema subset emitted by Nozomi's pipeline catalog. */
const parametersMatchSchema = (value: unknown, schema: Record<string, unknown>): boolean => {
  const types = Array.isArray(schema.type)
    ? schema.type.filter((type): type is string => typeof type === 'string')
    : typeof schema.type === 'string'
      ? [schema.type]
      : []

  if (types.length > 0 && !types.some((type) => jsonSchemaTypeMatches(value, type))) return false

  if (isFiniteNumber(value)) {
    if (typeof schema.minimum === 'number' && value < schema.minimum) return false
    if (typeof schema.maximum === 'number' && value > schema.maximum) return false
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum)
      return false
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum)
      return false
  }

  if (Array.isArray(value)) {
    return typeof schema.items === 'object' && schema.items !== null
      ? value.every((entry) =>
          parametersMatchSchema(entry, schema.items as Record<string, unknown>)
        )
      : true
  }

  if (typeof value !== 'object' || value === null) return true

  const required = Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === 'string')
    : []
  const properties =
    schema.properties && typeof schema.properties === 'object'
      ? (schema.properties as Record<string, unknown>)
      : {}
  if (!required.every((key) => Object.prototype.hasOwnProperty.call(value, key))) return false

  if (schema.additionalProperties === false) {
    if (Object.keys(value).some((key) => !Object.prototype.hasOwnProperty.call(properties, key)))
      return false
  }

  return Object.entries(value).every(([key, entry]) => {
    const property = properties[key]
    return typeof property !== 'object' || property === null
      ? true
      : parametersMatchSchema(entry, property as Record<string, unknown>)
  })
}

/** 保存済みの解析条件だけを再利用し、現在の資源・既定値で補完しない。 */
const retrySnapshot = (item: PositioningRunItem) => {
  const object = (value: unknown): Record<string, unknown> => {
    const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('Invalid saved snapshot')
    return parsed as Record<string, unknown>
  }
  const slotBindings = object(item.slot_bindings)
  const pipelineSnapshot = object(item.pipeline_snapshot)
  const parameters = object(item.parameters)
  const inputManifest = object(item.input_manifest)
  if (
    pipelineSnapshot.pipeline_id !== item.pipeline_id ||
    pipelineSnapshot.definition_version !== item.pipeline_version ||
    !/^[a-f0-9]{64}$/.test(item.pipeline_digest) ||
    Object.keys(slotBindings).length === 0
  )
    throw new Error('Incomplete saved snapshot')
  // hashのなかった旧入力を現在の内容で確定すると、元の解析条件が変わってしまう。
  for (const [slot, value] of Object.entries(inputManifest)) {
    if (slot === '__legacy_trajectory__') continue
    const assets = slot === '__ground_truth__' ? [value] : value
    if (!Array.isArray(assets) || assets.length === 0) throw new Error('Invalid saved inputs')
    for (const value of assets) {
      const asset = object(value)
      if (
        typeof asset.object_key !== 'string' ||
        !asset.object_key ||
        typeof asset.checksum_sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(asset.checksum_sha256)
      )
        throw new Error('Saved input digest unavailable')
    }
  }
  for (const slot of Object.keys(slotBindings)) {
    if (!Array.isArray(inputManifest[slot]) || inputManifest[slot].length === 0)
      throw new Error('Saved bound input unavailable')
  }
  return {
    recording_id: item.recording_id,
    pipeline_id: item.pipeline_id,
    slot_bindings: slotBindings,
    pipeline_snapshot: pipelineSnapshot,
    pipeline_digest: item.pipeline_digest,
    pipeline_version: item.pipeline_version,
    parameters,
    input_manifest: inputManifest,
  }
}

export const createPositioningAnalysisRun = async (
  actor: RequestActor,
  organizationId: string,
  key: string,
  body: PositioningAnalysisRunRequest,
  legacyTrajectory?: { trajectoryId: string; constraints: TrajectoryConstraints }
): Promise<
  | {
      ok: true
      value: {
        analysis_run_id: string
        status: 'accepted'
        item_count: number
      }
    }
  | { ok: false; error: Failure }
> => {
  const authorization = requireOrganizationManager(actor, organizationId)
  if (!authorization.ok) return { ok: false, error: authorization.error }
  if (!key.trim() || key.length > 200)
    return {
      ok: false,
      error: { type: 'IDEMPOTENCY_KEY_INVALID', status: 400 },
    }
  const requestedItemIds = body.retry_failed_item_ids ?? body.retry_item_ids
  let itemCount = requestedItemIds?.length ?? body.recording_ids.length * body.pipeline_ids.length
  const requestDigest = digest(body)
  const existing = await findPositioningRunByKey(organizationId, key)
  if (existing) {
    if (existing.request_digest !== requestDigest)
      return {
        ok: false,
        error: { type: 'IDEMPOTENCY_CONFLICT', status: 409 },
      }
    return {
      ok: true,
      value: {
        analysis_run_id: existing.id,
        status: 'accepted',
        item_count:
          body.retry_of_analysis_run_id && !requestedItemIds
            ? (await listPositioningItems(existing.id)).length
            : itemCount,
      },
    }
  }
  const parent = body.retry_of_analysis_run_id
    ? await findPositioningRunInOrganization(organizationId, body.retry_of_analysis_run_id)
    : undefined
  if (body.retry_of_analysis_run_id && !parent)
    return { ok: false, error: { type: 'RETRY_RUN_NOT_FOUND', status: 404 } }
  const failedIds = body.retry_failed_item_ids
  if (
    parent &&
    (Object.values(body.parameters_by_pipeline).some(
      (parameters) => Object.keys(parameters).length > 0
    ) ||
      body.ground_truth_csv !== undefined)
  )
    return {
      ok: false,
      error: { type: 'RETRY_CONDITIONS_OVERRIDE', status: 409 },
    }
  const parentItems = parent ? await listPositioningItems(parent.id) : []
  const retryItems = parentItems.filter((item) =>
    requestedItemIds
      ? requestedItemIds.includes(item.id)
      : body.recording_ids.includes(item.recording_id) &&
        body.pipeline_ids.includes(item.pipeline_id)
  )
  if (
    (parent || requestedItemIds) &&
    (!parent ||
      retryItems.length === 0 ||
      (requestedItemIds && retryItems.length !== requestedItemIds.length) ||
      (failedIds && retryItems.some((item) => item.status !== 'failed')) ||
      body.recording_ids.some((id) => !retryItems.some((item) => item.recording_id === id)) ||
      body.pipeline_ids.some((id) => !retryItems.some((item) => item.pipeline_id === id)) ||
      retryItems.some(
        (item) =>
          !body.recording_ids.includes(item.recording_id) ||
          !body.pipeline_ids.includes(item.pipeline_id)
      ))
  )
    return { ok: false, error: { type: 'RETRY_ITEMS_INVALID', status: 409 } }
  let retrySnapshots: ReturnType<typeof retrySnapshot>[] = []
  if (parent) {
    itemCount = retryItems.length
    try {
      retrySnapshots = retryItems.map(retrySnapshot)
    } catch {
      return {
        ok: false,
        error: { type: 'RETRY_SNAPSHOT_UNAVAILABLE', status: 409 },
      }
    }
  }
  const recordings = [] as {
    id: string
    floor_id: string
    floor_map_revision_id?: string
    constraints: unknown
    pedestrian_height_meters: number | null
  }[]
  for (const recordingId of body.recording_ids) {
    const recording = await findRecordingByIdForOrganization(recordingId, organizationId)
    const access = await findRecordingAuthorizationByIdForOrganization(recordingId, organizationId)
    if (!recording || !access)
      return { ok: false, error: { type: 'RECORDING_NOT_FOUND', status: 404 } }
    const recordingAccess = requireRecordingAccess(actor, access)
    if (!recordingAccess.ok) return { ok: false, error: { ...recordingAccess.error, status: 403 } }
    recordings.push({
      id: recording.id,
      floor_id: recording.floor_id,
      floor_map_revision_id: recording.floor_map_revision_id,
      constraints: recording.constraints,
      pedestrian_height_meters: recording.pedestrian_height_meters,
    })
  }
  if (
    !parent &&
    new Set(
      recordings.map(
        (recording) => `${recording.floor_id}:${recording.floor_map_revision_id ?? 'initial'}`
      )
    ).size > 1
  )
    return {
      ok: false,
      error: { type: 'RECORDING_SCOPE_INVALID', status: 409 },
    }
  const floor = parent
    ? undefined
    : await findMapRevision(
        recordings[0].floor_id,
        organizationId,
        recordings[0].floor_map_revision_id
      )
  const resolutions = [] as {
    pipeline: Pipeline
    recordings: (ResolvedPipelineRecording & {
      parameters: Record<string, unknown>
    })[]
  }[]
  for (const pipelineId of parent ? [] : body.pipeline_ids) {
    let resolved: Awaited<ReturnType<typeof resolvePipelineForExecution>>
    try {
      resolved = await resolvePipelineForExecution(
        pipelineId,
        body.recording_ids,
        undefined,
        !!legacyTrajectory
      )
    } catch (error) {
      if (error instanceof NozomiPipelineError && error.code === 'PIPELINE_NOT_FOUND')
        return {
          ok: false,
          error: {
            type: 'PIPELINE_NOT_FOUND',
            status: 404,
            message: String(error),
          },
        }
      return {
        ok: false,
        error: {
          type: 'NOZOMI_UNAVAILABLE',
          status: 502,
          message: String(error),
        },
      }
    }
    if (!resolved.ok) return { ok: false, error: { type: resolved.error.type, status: 409 } }
    if (
      legacyTrajectory &&
      resolved.value.recordings.some(
        ({ assets }) =>
          !assets.some(
            (asset) =>
              asset.data_type === 'resource.floor_map' &&
              asset.checksum_sha256 &&
              asset.floor_map_revision_id === floor?.id
          )
      )
    )
      return { ok: false, error: { type: 'PIPELINE_INPUT_UNAVAILABLE', status: 409 } }

    if (
      resolved.value.recordings.some((recording) =>
        recording.assets.some(
          (asset) => asset.data_type === 'resource.floor_map' && asset.validation_status !== 'valid'
        )
      )
    )
      return { ok: false, error: { type: 'FLOOR_MAP_IMAGE_UNAVAILABLE', status: 409 } }
    const explicitParameters = body.parameters_by_pipeline[pipelineId] ?? {}
    const parameterProperties =
      resolved.value.pipeline.definition.parameters_schema.properties &&
      typeof resolved.value.pipeline.definition.parameters_schema.properties === 'object'
        ? resolved.value.pipeline.definition.parameters_schema.properties
        : {}
    const acceptsParameter = (name: string) =>
      Object.prototype.hasOwnProperty.call(parameterProperties, name)
    const recordingsWithParameters = resolved.value.recordings.map((resolvedRecording) => {
      const recording = recordings.find(
        (candidate) => candidate.id === resolvedRecording.recording_id
      )
      const constraints = trajectoryConstraintsSchema.safeParse(
        legacyTrajectory?.constraints ?? recording?.constraints
      )
      const start = constraints.success
        ? constraints.data.find((constraint) => constraint.point_type === 'start')
        : undefined
      const derivedParameters: Record<string, unknown> = {}
      if (start) {
        if (acceptsParameter('origin_x')) derivedParameters.origin_x = start.x
        if (acceptsParameter('origin_y')) derivedParameters.origin_y = start.y
        if (start.direction !== undefined && acceptsParameter('initial_direction'))
          derivedParameters.initial_direction = start.direction
      }
      if (
        (!legacyTrajectory || start) &&
        floor?.scale !== null &&
        floor?.scale !== undefined &&
        acceptsParameter('floor_scale')
      ) {
        derivedParameters.floor_scale = floor.scale
      }
      return {
        ...resolvedRecording,
        parameters: {
          ...derivedParameters,
          ...explicitParameters,
          ...(recording?.pedestrian_height_meters != null && acceptsParameter('user_height_m')
            ? { user_height_m: recording.pedestrian_height_meters }
            : {}),
          ...(legacyTrajectory
            ? {
                initial_direction: start?.direction ?? 90,
                floor_scale: floor?.scale ?? 0.01,
              }
            : {}),
        },
      }
    })
    if (
      !legacyTrajectory &&
      recordingsWithParameters.some(
        ({ parameters }) =>
          !parametersMatchSchema(parameters, resolved.value.pipeline.definition.parameters_schema)
      )
    ) {
      return { ok: false, error: { type: 'PARAMETERS_INVALID', status: 400 } }
    }
    resolutions.push({
      pipeline: resolved.value.pipeline,
      recordings: recordingsWithParameters,
    })
  }
  try {
    const result = await db.transaction().execute(async (transaction) => {
      const run = await insertPositioningRun(
        {
          organization_id: organizationId,
          status: 'accepted',
          idempotency_key: key,
          request_digest: requestDigest,
          retry_of_run_id: body.retry_of_analysis_run_id ?? null,
          comparison_run_id: failedIds && parent ? (parent.comparison_run_id ?? parent.id) : null,
        },
        transaction
      )
      const groundTruthObjectKey = body.ground_truth_csv
        ? await putAnalysisGroundTruthCsv(organizationId, run.id, body.ground_truth_csv)
        : null
      const groundTruthManifest = body.ground_truth_csv
        ? {
            object_key:
              groundTruthObjectKey ?? buildAnalysisGroundTruthObjectKey(organizationId, run.id),
            checksum_sha256: createHash('sha256').update(body.ground_truth_csv).digest('hex'),
            data_type: 'ground_truth_trajectory',
            schema_version: '1',
            format: 'csv',
          }
        : undefined
      if (legacyTrajectory) {
        await insertTrajectory(
          {
            id: legacyTrajectory.trajectoryId,
            organization_id: organizationId,
            recording_id: recordings[0].id,
            floor_id: recordings[0].floor_id,
            floor_map_revision_id: floor?.id,
            status: 'processing',
            constraints: legacyTrajectory.constraints,
          },
          transaction
        )
      }
      const items = parent
        ? retrySnapshots.map((snapshot) => ({
            ...snapshot,
            analysis_run_id: run.id,
            status: 'queued',
            error: null,
          }))
        : resolutions.flatMap(({ pipeline, recordings }) =>
            recordings.map(({ recording_id, bindings, assets, parameters }) => ({
              ...(legacyTrajectory
                ? {
                    id: legacyTrajectory.trajectoryId,
                    result_trajectory_id: legacyTrajectory.trajectoryId,
                  }
                : {}),
              analysis_run_id: run.id,
              recording_id,
              pipeline_id: pipeline.definition.pipeline_id,
              status: 'queued',
              slot_bindings: bindings,
              pipeline_snapshot: pipeline.definition,
              pipeline_digest: pipeline.digest,
              pipeline_version: pipeline.definition.definition_version,
              parameters,
              input_manifest: {
                ...(legacyTrajectory
                  ? {
                      __legacy_trajectory__: {
                        version: 1,
                        profile: 'legacy-single-trajectory-v1',
                        csv_columns: [
                          'step_index',
                          'rikka_timestamp_s',
                          'rikka_x',
                          'rikka_y',
                          'x',
                          'y',
                        ],
                        timestamp_origin: 'first_step',
                        coordinate_system: legacyTrajectory.constraints.some(
                          (point) => point.point_type === 'start'
                        )
                          ? 'pixel'
                          : 'local_meter',
                        defaulted_parameters: [
                          ...(floor?.scale == null ? ['floor_scale'] : []),
                          ...(!legacyTrajectory.constraints.some(
                            (point) => point.point_type === 'start' && point.direction !== undefined
                          )
                            ? ['initial_direction']
                            : []),
                        ],
                        waypoints_applied: false,
                        goals_applied: false,
                        constraints: legacyTrajectory.constraints,
                      },
                    }
                  : {}),
                ...(assets.some((asset) => asset.data_type === 'resource.floor_map')
                  ? {
                      __floor_map__: assets.filter(
                        (asset) => asset.data_type === 'resource.floor_map'
                      ),
                    }
                  : {}),
                ...Object.fromEntries(
                  Object.entries(bindings).map(([slot_id, assetId]) => [
                    slot_id,
                    assets
                      .filter((asset) => asset.data_asset_id === assetId)
                      .map((asset) => ({
                        data_asset_id: asset.data_asset_id,
                        data_asset_object_id: asset.data_asset_object_id,
                        object_key: asset.object_key,
                        checksum_sha256: asset.checksum_sha256,
                        data_type: asset.data_type,
                        schema_version: asset.schema_version,
                        format: asset.format,
                        ...(asset.floor_map_revision_id
                          ? {
                              floor_map_revision_id: asset.floor_map_revision_id,
                              scale: asset.scale,
                              map_width_px: asset.map_width_px,
                              map_height_px: asset.map_height_px,
                            }
                          : {}),
                      })),
                  ])
                ),
                ...(groundTruthManifest ? { __ground_truth__: groundTruthManifest } : {}),
              },
              error: null,
            }))
          )
      const insertedItems = await insertPositioningItems(items, transaction)
      await insertOutboxJobs(
        insertedItems.map((item) => ({
          job_type: 'positioning_analysis_dispatch',
          payload: { analysis_run_item_id: item.id },
          status: 'pending',
          attempts: 0,
          max_attempts: 3,
          run_at: new Date(),
        })),
        transaction
      )
      return run
    })
    return {
      ok: true,
      value: {
        analysis_run_id: result.id,
        status: 'accepted',
        item_count: itemCount,
      },
    }
  } catch (error) {
    if (String(error).includes('positioning_analysis_runs_organization_idempotency_key_key')) {
      const retry = await findPositioningRunByKey(organizationId, key)
      if (retry?.request_digest === requestDigest)
        return {
          ok: true,
          value: {
            analysis_run_id: retry.id,
            status: 'accepted',
            item_count: itemCount,
          },
        }
    }
    throw error
  }
}
