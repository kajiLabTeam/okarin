export {
  countBeacons,
  findBeacon,
  insertBeaconWithFloorLock,
  listBeacons,
  updateBeacon,
} from './beacon-repository.js'
export { beaconLayout, configurationVersion } from './configuration-version.js'
export type { BeaconLayoutRow, ConfigurationBeacon } from './configuration-version.js'
export type { Beacon, BeaconUpdate, NewBeacon } from './beacon-repository.js'
