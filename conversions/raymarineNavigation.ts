import path from 'path'
import * as geolib from 'geolib'
import _ from 'lodash'
import {
  PGN_130848_SeatalkWaypointInformation,
  PGN_130918_SeatalkRouteInformation
} from '@canboat/ts-pgns'
import type { PluginOptions } from '../schema'
import { App, Plugin, Conversion } from '../types'
import { CalcValues, calcValuesOf, latestCalcValues } from '../calcValues'
import { angle0To2Pi } from '../angles'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { courseOrigin } = require('../nmea2000Source')

type RaymarinePgn =
  PGN_130848_SeatalkWaypointInformation | PGN_130918_SeatalkRouteInformation

// The course change path sends these PGNs at most this often, whatever
// produces the changes; the timer sends a value held back by it.
const raymarineOnChangeMinInterval = 1000

// An incrementing SID so that a receiver can tell one 130848 from the next.
let sid130848 = 0

// The calculated values stop being meaningful a while after they were last
// updated. The server's meta.timeout staleness handling is off by default, so
// the timer has to expire them itself rather than repeat a stale value.
const raymarineCalcValueTimeout = 10000

function toRadians(value: number): number {
  return (value * Math.PI) / 180
}

function routePointAt(
  route: any,
  index: number,
  reverse: boolean
): [number, number] {
  const coordinates = route.feature.geometry.coordinates
  return coordinates[reverse ? coordinates.length - 1 - index : index] as [
    number,
    number
  ]
}

// The leaf's timestamp in milliseconds, whether the tree stores it as a number
// or as the ISO string a delta carries.
function leafTimestamp(update: any): number | undefined {
  if (typeof update.timestamp === 'number') return update.timestamp
  if (typeof update.timestamp === 'string') {
    const parsed = Date.parse(update.timestamp)
    if (!Number.isNaN(parsed)) return parsed
  }
  return undefined
}

// A value from a Signal K tree node, or undefined once it is stale.
function freshValue(node: any, timeout?: number): any {
  if (node == null) return undefined
  if (!(node instanceof Object) || !('value' in node)) return node
  const timestamp = leafTimestamp(node)
  if (timeout != null && timestamp != null && timestamp + timeout <= Date.now())
    return undefined
  return node.value
}

// Raymarine waypoint information (130848), or null without a destination. The
// calculated values are read from a subscription or the Signal K tree and the
// destination from the Course API, so the same data can be sent by the timer
// and by a course change.
async function raymarineRouteWP(
  app: App,
  latest: CalcValues = {}
): Promise<PGN_130848_SeatalkWaypointInformation[] | null> {
  const course = await app.courseApi.getCourse()
  if (!course?.nextPoint) return null

  const calcValues = calcValuesOf(app, latest)
  const distance = freshValue(calcValues.distance, raymarineCalcValueTimeout)
  // Without a distance the frame would go out empty every second; wait for the
  // calculated values to be available and fresh.
  if (distance == null) return null

  let waypointId = 1
  let waypointName = 'Destination'
  if (course.activeRoute && typeof course.activeRoute.pointIndex === 'number') {
    waypointId = course.activeRoute.pointIndex + 1
    waypointName = 'Waypoint ' + waypointId.toString()
  }

  sid130848 = sid130848 == 252 ? 0 : sid130848 + 1

  // The class sets Raymarine and Marine Industry itself.
  return [
    new PGN_130848_SeatalkWaypointInformation(
      {
        sid: sid130848,
        waypointName: waypointName,
        waypointSequence: waypointId.toString().padStart(4, '0'),
        bearingToWaypointTrue: angle0To2Pi(
          freshValue(calcValues.bearingTrue, raymarineCalcValueTimeout)
        ),
        bearingToWaypointMagnetic: angle0To2Pi(
          freshValue(calcValues.bearingMagnetic, raymarineCalcValueTimeout)
        ),
        distanceToWaypoint: distance
      },
      255
    )
  ]
}

// Raymarine current and next waypoint information (130918), or null without a
// destination. Like 130848, the calculated values are read from a subscription
// or the tree and the vessel position from the tree, so the timer and a course
// change share the same worker.
async function raymarineRouteInfo(
  app: App,
  latest: CalcValues = {}
): Promise<PGN_130918_SeatalkRouteInformation[] | null> {
  const course = await app.courseApi.getCourse()
  if (!course?.nextPoint) return null

  const calcValues = calcValuesOf(app, latest)
  const distance = freshValue(calcValues.distance, raymarineCalcValueTimeout)
  const bearingTrue = freshValue(
    calcValues.bearingTrue,
    raymarineCalcValueTimeout
  )
  const position = app.getSelfPath('navigation.position')?.value

  // A route point index that is missing or not a number is no active route, the
  // same guard 130848 uses, so the two PGNs cannot disagree on the waypoint.
  const pointIndex =
    course.activeRoute && typeof course.activeRoute.pointIndex === 'number'
      ? course.activeRoute.pointIndex
      : undefined
  const reverse = Boolean(course.activeRoute?.reverse)

  let currentWaypointId = 1
  let currentWaypointName = 'Destination'
  let nextWaypointId = 255
  let nextWaypointName: string | undefined = undefined
  let unknownFlags = 0
  let bearingCurrentToNext: number | undefined = undefined
  let bearingPositionToNext: number | undefined = undefined
  let distancePositionToNext: number | undefined = undefined

  if (pointIndex !== undefined) {
    currentWaypointId = pointIndex + 1
    currentWaypointName = 'Waypoint ' + currentWaypointId.toString()
  }

  if (
    pointIndex === undefined ||
    pointIndex + 1 == course.activeRoute.pointTotal
  ) {
    unknownFlags = 13
    distancePositionToNext = distance
    bearingPositionToNext = bearingTrue
  } else {
    // A route resource can be missing or unreadable; without its coordinates
    // there is no next leg to send.
    let route: any
    try {
      route = await app.resourcesApi.getResource(
        'routes',
        path.basename(course.activeRoute.href)
      )
    } catch {
      return null
    }
    const coordinates = route?.feature?.geometry?.coordinates
    if (!Array.isArray(coordinates)) return null

    if (pointIndex + 2 == course.activeRoute.pointTotal) unknownFlags = 4

    nextWaypointId = currentWaypointId + 1
    nextWaypointName = 'Waypoint ' + nextWaypointId.toString()
    const nextWaypointLatLng = routePointAt(route, pointIndex + 1, reverse)

    // A stale position is nulled by the server; without one the position-to-next
    // bearing and distance stay unset rather than throwing in geolib.
    if (position != null) {
      bearingPositionToNext = toRadians(
        geolib.getGreatCircleBearing(position, nextWaypointLatLng)
      )
      distancePositionToNext = geolib.getPreciseDistance(
        position,
        nextWaypointLatLng
      )
    }

    const currentWaypointLatLng = routePointAt(route, pointIndex, reverse)
    bearingCurrentToNext = toRadians(
      geolib.getGreatCircleBearing(currentWaypointLatLng, nextWaypointLatLng)
    )
  }

  // The class sets Raymarine and Marine Industry itself.
  return [
    new PGN_130918_SeatalkRouteInformation(
      {
        currentWaypointName: currentWaypointName,
        currentWaypointSequence: currentWaypointId,
        nextWaypointSequence: nextWaypointId,
        nextWaypointName: nextWaypointName,
        unknown: unknownFlags,
        bearingCurrentWaypointToNextWaypointTrue:
          angle0To2Pi(bearingCurrentToNext),
        bearingPositionToNextWaypointTrue: angle0To2Pi(bearingPositionToNext),
        distancePositionToNextWaypoint: distancePositionToNext
      },
      255
    )
  ]
}

module.exports = (app: App, plugin: Plugin): Conversion[] => {
  return [
    {
      title: 'Raymarine Route and Waypoint Information (130848, 130918)',
      optionKey: 'RAYMARINENAV',
      conversions: (options: PluginOptions): Conversion[] => {
        const origin = courseOrigin(
          app,
          options?.RAYMARINENAV?.allowNmea2000Sources
        )
        const calcValues = latestCalcValues()

        // A timer and a course change both send through a rate-limited sender,
        // so a change just before a timer tick cannot put two of the same PGN on
        // the bus in the same second. A send that produces nothing does not
        // count.
        function rateLimited(
          worker: (
            app: App,
            latest: CalcValues
          ) => Promise<RaymarinePgn[] | null>
        ) {
          let lastSentAt = 0
          let lastChangeSentAt = 0
          let inFlight = false
          return async (
            app: App,
            onCourseChange: boolean
          ): Promise<RaymarinePgn[] | null> => {
            if (origin.withheld()) return null
            // Reserve the slot before awaiting, so the timer and a course change
            // cannot both pass the check while the other's worker is pending.
            if (inFlight) return null
            const now = Date.now()
            const since = onCourseChange ? lastSentAt : lastChangeSentAt
            if (now - since < raymarineOnChangeMinInterval) return null
            inFlight = true
            try {
              const pgns = await worker(app, calcValues.values)
              if (pgns != null) {
                const sentAt = Date.now()
                lastSentAt = sentAt
                if (onCourseChange) lastChangeSentAt = sentAt
              }
              return pgns
            } finally {
              inFlight = false
            }
          }
        }

        // A course change sends at once, but only when the course itself changed
        // and there is a destination; the sender applies the shared rate limit.
        function onCourseChange(
          sender: (
            app: App,
            onCourseChange: boolean
          ) => Promise<RaymarinePgn[] | null>
        ) {
          let lastCourse: unknown
          return (
            activeRoute: unknown,
            nextPoint: unknown,
            previousPoint: unknown
          ) => {
            const course = [activeRoute, nextPoint, previousPoint]
            if (_.isEqual(course, lastCourse)) return null
            lastCourse = course
            if (!nextPoint) return null
            return sender(app, true)
          }
        }

        const courseKeys = [
          'navigation.course.activeRoute',
          'navigation.course.nextPoint',
          'navigation.course.previousPoint'
        ]
        const sendRouteWP = rateLimited(raymarineRouteWP)
        const sendRouteInfo = rateLimited(raymarineRouteInfo)

        return [
          {
            // The values are read per tick and expired by age, so that a value
            // that has stopped updating is not sent forever.
            interval: 1000,
            sourceType: 'timer',
            withheld: origin.withheld,
            callback: (app: App) => sendRouteWP(app, false),
            tests: [
              {
                input: [mockApp],
                expected: [
                  {
                    __preprocess__: (testResult: any) => {
                      // the SID increments on every message
                      delete testResult.fields.SID
                    },
                    prio: 7,
                    pgn: 130848,
                    dst: 255,
                    fields: {
                      'Industry Code': 'Marine Industry',
                      'Manufacturer Code': 'Raymarine',
                      'Waypoint Name': 'Waypoint 1',
                      'Waypoint Sequence': '0001',
                      'Bearing to Waypoint, True': 0.1885,
                      'Bearing to Waypoint, Magnetic': 0.3392,
                      'Distance to Waypoint': 1915751
                    }
                  }
                ]
              },
              {
                // no distance: the frame would be empty, so nothing goes out
                input: [mockNoDistanceApp],
                expected: []
              },
              {
                // stale distance: nothing goes out rather than repeat it
                input: [mockStaleDistanceApp],
                expected: []
              }
            ]
          },
          {
            keys: courseKeys,
            withheld: origin.withheld,
            // The timer repeats it with fresh values: resending what a course
            // change gave would repeat its distance and bearing after they
            // have expired, between the timer's
            stateful: true,
            callback: onCourseChange(sendRouteWP),
            tests: [
              {
                // no course
                input: [null, null, null],
                expected: []
              }
            ]
          },
          {
            interval: 1000,
            sourceType: 'timer',
            withheld: origin.withheld,
            callback: (app: App) => sendRouteInfo(app, false),
            tests: [
              {
                input: [mockApp],
                expected: [
                  {
                    prio: 7,
                    pgn: 130918,
                    dst: 255,
                    fields: {
                      'Industry Code': 'Marine Industry',
                      'Manufacturer Code': 'Raymarine',
                      'Current Waypoint Name': 'Waypoint 1',
                      'Current Waypoint Sequence': 1,
                      'Next Waypoint Name': 'Waypoint 2',
                      'Next Waypoint Sequence': 2,
                      Unknown: 0,
                      'Bearing, Current Waypoint to Next Waypoint, True': 4.225,
                      'Bearing, Position to Next Waypoint, True': 4.0099,
                      'Distance, Position to Next Waypoint': 374
                    }
                  }
                ]
              },
              {
                input: [mockReverseApp],
                expected: [
                  {
                    prio: 7,
                    pgn: 130918,
                    dst: 255,
                    fields: {
                      'Industry Code': 'Marine Industry',
                      'Manufacturer Code': 'Raymarine',
                      'Current Waypoint Name': 'Waypoint 1',
                      'Current Waypoint Sequence': 1,
                      'Next Waypoint Name': 'Waypoint 2',
                      'Next Waypoint Sequence': 2,
                      Unknown: 0,
                      'Bearing, Current Waypoint to Next Waypoint, True': 6.2151,
                      'Bearing, Position to Next Waypoint, True': 4.9131,
                      'Distance, Position to Next Waypoint': 143516
                    }
                  }
                ]
              },
              {
                // a stale position is nulled by the server: the position-to-next
                // bearing and distance are left unset rather than throwing
                input: [mockNoPositionApp],
                expected: [
                  {
                    prio: 7,
                    pgn: 130918,
                    dst: 255,
                    fields: {
                      'Industry Code': 'Marine Industry',
                      'Manufacturer Code': 'Raymarine',
                      'Current Waypoint Name': 'Waypoint 1',
                      'Current Waypoint Sequence': 1,
                      'Next Waypoint Name': 'Waypoint 2',
                      'Next Waypoint Sequence': 2,
                      Unknown: 0,
                      'Bearing, Current Waypoint to Next Waypoint, True': 4.225
                    }
                  }
                ]
              },
              {
                // an activeRoute without a numeric pointIndex is no route: waypoint 1
                // "Destination", the same as 130848
                input: [mockNoRouteIndexApp],
                expected: [
                  {
                    prio: 7,
                    pgn: 130918,
                    dst: 255,
                    fields: {
                      'Industry Code': 'Marine Industry',
                      'Manufacturer Code': 'Raymarine',
                      'Current Waypoint Name': 'Destination',
                      'Current Waypoint Sequence': 1,
                      'Next Waypoint Sequence': 255,
                      Unknown: 13,
                      'Bearing, Position to Next Waypoint, True': 1.23,
                      'Distance, Position to Next Waypoint': 500
                    }
                  }
                ]
              }
            ]
          },
          {
            keys: courseKeys,
            withheld: origin.withheld,
            // The timer repeats it with fresh values: resending what a course
            // change gave would repeat its distance and bearing after they
            // have expired, between the timer's
            stateful: true,
            callback: onCourseChange(sendRouteInfo),
            tests: [
              {
                // no course
                input: [null, null, null],
                expected: []
              }
            ]
          },
          origin.conversion,
          calcValues.conversion
        ]
      }
    }
  ]
}

// The course values and vessel position as the workers read them: nested so
// that a subtree can be read in one getSelfPath call.
function mockSelf(values: Record<string, unknown>) {
  const tree = {}
  Object.entries(values).forEach(([key, value]) => {
    _.set(tree, key, { value })
  })
  return (key: string) => _.get(tree, key)
}

var mockApp = {
  courseApi: {
    getCourse: () => {
      return {
        nextPoint: {
          position: {
            longitude: -78.635903,
            latitude: 26.517348
          },
          type: 'Location'
        },
        activeRoute: {
          href: 'mock',
          pointIndex: 0,
          pointTotal: 12
        }
      }
    }
  },
  resourcesApi: {
    getResource: () => {
      return {
        name: 'Lucaya To West Palm Beach',
        description: 'Your route',
        feature: {
          type: 'Feature',
          properties: {
            _gpxType: 'rte',
            name: 'Lucaya To West Palm Beach',
            cmt: 'redID',
            desc: 'Your route'
          },
          geometry: {
            type: 'LineString',
            coordinates: [
              [-78.635903, 26.517348],
              [-78.637866, 26.516417],
              [-78.637737, 26.515296],
              [-78.636158, 26.514194],
              [-78.634808, 26.511982],
              [-78.62966, 26.49787],
              [-78.62181, 26.486673],
              [-78.7087, 26.476476],
              [-80.023545, 26.771407],
              [-80.037314, 26.772696],
              [-80.049322, 26.768562],
              [-80.047748, 26.747961]
            ]
          }
        }
      }
    }
  },
  getSelfPath: mockSelf({
    'navigation.course.calcValues.distance': 1915751,
    'navigation.course.calcValues.bearingTrue': 0.1885,
    'navigation.course.calcValues.bearingMagnetic': 0.3392,
    'navigation.position': {
      longitude: -78.6349923366475,
      latitude: 26.51859369671446
    }
  })
}

var mockReverseApp = {
  ...mockApp,
  courseApi: {
    getCourse: () => ({
      ...mockApp.courseApi.getCourse(),
      activeRoute: {
        ...mockApp.courseApi.getCourse().activeRoute,
        reverse: true
      }
    })
  }
}

// No navigation.position: the server has nulled a stale position.
var mockNoPositionApp = {
  ...mockApp,
  getSelfPath: mockSelf({
    'navigation.course.calcValues.distance': 1915751,
    'navigation.course.calcValues.bearingTrue': 0.1885,
    'navigation.course.calcValues.bearingMagnetic': 0.3392
  })
}

// An activeRoute without a numeric pointIndex.
var mockNoRouteIndexApp = {
  ...mockApp,
  courseApi: {
    getCourse: () => {
      return {
        nextPoint: {
          position: {
            longitude: -78.635903,
            latitude: 26.517348
          },
          type: 'Location'
        },
        activeRoute: {
          href: 'mock',
          pointTotal: 12
        }
      }
    }
  },
  getSelfPath: mockSelf({
    'navigation.course.calcValues.distance': 500,
    'navigation.course.calcValues.bearingTrue': 1.23
  })
}

// A destination with no calculated distance yet.
var mockNoDistanceApp = {
  ...mockApp,
  getSelfPath: mockSelf({
    'navigation.course.calcValues.bearingTrue': 0.1885,
    'navigation.course.calcValues.bearingMagnetic': 0.3392
  })
}

// A calculated distance that has stopped updating.
var mockStaleDistanceApp = {
  ...mockApp,
  getSelfPath: (key: string) => {
    if (key !== 'navigation.course.calcValues') return undefined
    return {
      distance: {
        value: 1915751,
        timestamp: Date.now() - raymarineCalcValueTimeout - 1
      },
      bearingTrue: {
        value: 0.1885,
        timestamp: Date.now() - raymarineCalcValueTimeout - 1
      },
      bearingMagnetic: {
        value: 0.3392,
        timestamp: Date.now() - raymarineCalcValueTimeout - 1
      }
    }
  }
}
