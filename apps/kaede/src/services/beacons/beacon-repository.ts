import { sql } from 'kysely'
import type { Insertable, Selectable, Updateable } from 'kysely'
import type { PaginationOptions } from '../../schemas/pagination.js'
import type { Beacons } from '../db/generated.js'
import { db } from '../db/index.js'
import type { DbExecutor } from '../executor.js'

export type Beacon = Selectable<Beacons>
export type NewBeacon = Insertable<Beacons>
export type BeaconUpdate = Updateable<Beacons>

export const listBeacons = async (
  floorId: string,
  includeDisabled = false,
  options?: PaginationOptions,
  executor: DbExecutor = db
) => {
  let query = executor
    .selectFrom('beacons')
    .selectAll()
    .where('floor_id', '=', floorId)
    .where('deleted_at', 'is', null)
  if (!includeDisabled) query = query.where('enabled', '=', true)
  if (options?.cursor) {
    const cursor = options.cursor
    query = query.where((expressionBuilder) =>
      expressionBuilder.or([
        expressionBuilder.eb('created_at', '<', new Date(cursor.createdAt)),
        expressionBuilder
          .eb('created_at', '=', new Date(cursor.createdAt))
          .and('id', '<', cursor.id),
      ])
    )
  }
  query = query.orderBy('created_at', 'desc').orderBy('id', 'desc')
  if (options) query = query.limit(options.limit + 1)
  return query.execute()
}

export const countBeacons = async (
  floorId: string,
  includeDisabled = false,
  executor: DbExecutor = db
) => {
  let query = executor
    .selectFrom('beacons')
    .select(({ fn }) => fn.countAll<string>().as('count'))
    .where('floor_id', '=', floorId)
    .where('deleted_at', 'is', null)
  if (!includeDisabled) query = query.where('enabled', '=', true)
  const row = await query.executeTakeFirstOrThrow()
  return Number(row.count)
}

export const findBeacon = async (
  organizationId: string,
  beaconId: string,
  executor: DbExecutor = db
) =>
  executor
    .selectFrom('beacons')
    .selectAll()
    .where('id', '=', beaconId)
    .where('organization_id', '=', organizationId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()

export const insertBeaconWithFloorLock = async (value: NewBeacon) =>
  db.transaction().execute(async (tx) => {
    const floor = await tx
      .selectFrom('floors')
      .select(['id', 'current_map_revision_id'])
      .where('id', '=', value.floor_id)
      .forUpdate()
      .executeTakeFirstOrThrow()
    if ((await countBeacons(value.floor_id, true, tx)) >= 1000) return undefined
    const beacon = await tx
      .insertInto('beacons')
      .values(value)
      .returningAll()
      .executeTakeFirstOrThrow()
    if (floor.current_map_revision_id)
      await tx
        .updateTable('floor_map_revisions')
        .set({ beacons_need_review: false })
        .where('id', '=', floor.current_map_revision_id)
        .execute()
    return beacon
  })

export const updateBeacon = async (current: Beacon, patch: BeaconUpdate) =>
  db.transaction().execute(async (tx) => {
    const floorId = patch.floor_id ?? current.floor_id
    const moving = floorId !== current.floor_id
    // Acquire both locks in the same order for simultaneous transfers in opposite directions.
    const floors = await tx
      .selectFrom('floors')
      .select(['id', 'current_map_revision_id', 'map_width_px', 'map_height_px'])
      .where('organization_id', '=', current.organization_id)
      .where('deleted_at', 'is', null)
      .where('id', 'in', [current.floor_id, floorId])
      .orderBy('id')
      .forUpdate()
      .execute()
    const target = floors.find((floor) => floor.id === floorId)
    if (!target || floors.length !== (moving ? 2 : 1))
      return { error: { type: 'FLOOR_NOT_FOUND', floorId } } as const
    if (
      !patch.deleted_at &&
      ((moving && (patch.pixel_x === undefined || patch.pixel_y === undefined)) ||
        (patch.pixel_x ?? current.pixel_x) >= (target.map_width_px ?? 0) ||
        (patch.pixel_y ?? current.pixel_y) >= (target.map_height_px ?? 0))
    )
      return { error: { type: 'BEACON_COORDINATES_INVALID', floorId } } as const

    if (moving && (await countBeacons(floorId, true, tx)) >= 1000)
      return { error: { type: 'BEACON_LIMIT_REACHED', floorId, limit: 1000 } } as const

    const updated = await tx
      .updateTable('beacons')
      .set(patch)
      .where('id', '=', current.id)
      .where('organization_id', '=', current.organization_id)
      .where('floor_id', '=', current.floor_id)
      // The JSON response and pg Date expose milliseconds, while PostgreSQL stores microseconds.
      .where(
        sql<boolean>`date_trunc('milliseconds', updated_at) = ${current.updated_at}::timestamptz`
      )
      .where('deleted_at', 'is', null)
      .returningAll()
      .executeTakeFirst()
    if (!updated) return { error: { type: 'BEACON_CONFLICT' } } as const
    const revisions = floors.flatMap((floor) => floor.current_map_revision_id ?? [])
    if (revisions.length)
      await tx
        .updateTable('floor_map_revisions')
        .set({ beacons_need_review: false })
        .where('id', 'in', revisions)
        .execute()
    return updated
  })
