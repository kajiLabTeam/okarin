import { db } from '../services/db/index.js'
import { cleanupEmptyRecordings } from '../services/recordings/cleanup.js'

try {
  const args = process.argv.slice(2)
  if (args.length > 1 || (args.length && args[0] !== '--execute')) {
    throw new Error('Usage: node dist/cli/cleanup-empty-recordings.js [--execute]')
  }
  const result = await cleanupEmptyRecordings(args[0] === '--execute')
  console.log(JSON.stringify(result))
  if (result.errors) process.exitCode = 1
} finally {
  await db.destroy()
}
