import { App, Conversion } from './types'

export const CALC_VALUES = 'navigation.course.calcValues'

export type CalcValues = Record<string, { value: unknown; timestamp: string }>

// The latest calculated course values, from a subscription. A course provider
// such as @signalk/course-provider sends them as Signal K v2 deltas, which
// subscriptions get but the server keeps out of the tree that getSelfPath
// reads. Each is kept as the tree keeps a leaf, with its update's timestamp,
// so that it expires the same way. A conversion that reads the calculated
// values adds the conversion to its own, and reads them with calcValuesOf, or
// reads a single one from values, falling back to the tree.
export function latestCalcValues(): {
  values: CalcValues
  conversion: Conversion
} {
  const values: CalcValues = {}
  const prefix = `${CALC_VALUES}.`
  return {
    values,
    conversion: {
      sourceType: 'subscription',
      context: 'vessels.self',
      keys: [`${CALC_VALUES}.*`],
      // Sends nothing, so it takes every update, as the tree does; a course
      // from NMEA 2000 is withheld by its origin instead
      preventsNmea2000Echo: true,
      // Keeps what it was given and sends nothing, so there is nothing to
      // resend
      stateful: true,
      callback: (delta: {
        updates?: {
          timestamp?: string
          values?: { path: string; value: unknown }[]
        }[]
      }) => {
        ;(delta.updates || []).forEach((update) => {
          const timestamp = update.timestamp ?? new Date().toISOString()
          ;(update.values || []).forEach(({ path, value }) => {
            if (path.startsWith(prefix))
              values[path.slice(prefix.length)] = { value, timestamp }
          })
        })
        return null
      },
      // Sends nothing. An update here would change the values that the
      // conversion's other tests read, so none is given.
      tests: [{ input: [{ updates: [] }], expected: [] }]
    }
  }
}

// The calculated course values as tree nodes. The subscription has the
// values sent as v1 and as v2 deltas and is the latest; the tree has those
// sent as v1 deltas, for what the subscription has not had.
export function calcValuesOf(
  app: App,
  latest: CalcValues = {}
): Record<string, any> {
  return { ...(app.getSelfPath(CALC_VALUES) || {}), ...latest }
}
