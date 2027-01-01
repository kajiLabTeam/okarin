import { z } from '@hono/zod-openapi'
import { isoDatetimeSchema, uuidSchema } from './common.js'

// iBeaconのUUIDは任意の128bit識別子であり、データベース用UUIDのように
// RFCで定義されたバージョンやvariantを含む必要はない。
export const ibeaconUuidSchema = z
  .string()
  .regex(
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
    'iBeacon UUID must be a 128-bit hexadecimal identifier'
  )

export const beaconMacAddressSchema = z
  .string()
  .regex(
    /^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$/,
    'MAC address must be six hexadecimal octets separated by colons'
  )
  .transform((value) => value.toLowerCase())

export const ibeaconConfigSchema = z
  .object({
    uuid: ibeaconUuidSchema,
    major: z.number().int().min(0).max(65535),
    minor: z.number().int().min(0).max(65535),
    mac_address: beaconMacAddressSchema.optional(),
  })
  .strict()

export const beaconFormatTypeSchema = z.literal('ibeacon')

export const beaconSchema = z
  .object({
    beacon_id: uuidSchema,
    organization_id: uuidSchema,
    floor_id: uuidSchema,
    format_type: beaconFormatTypeSchema,
    format_config: ibeaconConfigSchema,
    name: z.string().min(1),
    pixel_x: z.number().nonnegative(),
    pixel_y: z.number().nonnegative(),
    note: z.string().nullable(),
    enabled: z.boolean(),
    deleted_at: isoDatetimeSchema.nullable(),
    created_at: isoDatetimeSchema,
    updated_at: isoDatetimeSchema,
  })
  .openapi('Beacon')

export const createBeaconRequestSchema = z
  .object({
    format_type: beaconFormatTypeSchema.default('ibeacon'),
    uuid: ibeaconUuidSchema,
    major: z.number().int().min(0).max(65535),
    minor: z.number().int().min(0).max(65535),
    mac_address: beaconMacAddressSchema.optional(),
    name: z.string().trim().min(1).max(200),
    pixel_x: z.number().nonnegative(),
    pixel_y: z.number().nonnegative(),
    note: z.string().max(2000).nullable().optional(),
    enabled: z.boolean().default(true),
  })
  .strict()
  .openapi('CreateBeaconRequest')

export const updateBeaconRequestSchema = z
  .object({
    floor_id: uuidSchema.optional(),
    expected_floor_id: uuidSchema.optional(),
    expected_updated_at: isoDatetimeSchema.optional(),
    format_type: beaconFormatTypeSchema.optional(),
    uuid: ibeaconUuidSchema.optional(),
    major: z.number().int().min(0).max(65535).optional(),
    minor: z.number().int().min(0).max(65535).optional(),
    mac_address: beaconMacAddressSchema.nullable().optional(),
    name: z.string().trim().min(1).max(200).optional(),
    pixel_x: z.number().nonnegative().optional(),
    pixel_y: z.number().nonnegative().optional(),
    note: z.string().max(2000).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      !Object.keys(value).some(
        (key) => key !== 'expected_floor_id' && key !== 'expected_updated_at'
      )
    )
      context.addIssue({ code: 'custom', message: 'patch must not be empty' })
  })
  .openapi('UpdateBeaconRequest')

export const beaconListResponseSchema = z
  .object({
    beacons: z.array(beaconSchema),
    pagination: z.object({
      next_cursor: z.string().nullable(),
      total_count: z.number().int().nonnegative(),
    }),
  })
  .openapi('BeaconListResponse')

export const recordingBeaconConfigResponseSchema = z
  .object({
    configuration_version: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    beacons: z.array(beaconSchema),
  })
  .openapi('RecordingBeaconConfigResponse')

export const beaconParamsSchema = z.object({ organizationId: uuidSchema, beaconId: uuidSchema })
export const floorBeaconParamsSchema = z.object({ organizationId: uuidSchema, floorId: uuidSchema })
export type CreateBeaconRequest = z.infer<typeof createBeaconRequestSchema>
export type UpdateBeaconRequest = z.infer<typeof updateBeaconRequestSchema>
export type BeaconResponse = z.infer<typeof beaconSchema>
