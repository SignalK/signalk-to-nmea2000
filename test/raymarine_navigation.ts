import chai from 'chai'
chai.should()
import { FromPgn, pgnToActisenseSerialFormat } from '@canboat/canboatjs'
import { PGN } from '@canboat/ts-pgns'

const createRaymarineNavigation = require('../dist/conversions/raymarineNavigation')

const parser = new FromPgn({ useCamel: false })

const ROUTE = {
  feature: {
    geometry: {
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

interface MockOptions {
  distance?: number
  position?: { longitude: number; latitude: number } | null
  route?: typeof ROUTE | null
  activeRoute?: {
    href: string
    pointIndex: number
    pointTotal: number
    reverse?: boolean
  }
}

function mockApp({
  distance = 1915751,
  position = { longitude: -78.6349923366475, latitude: 26.51859369671446 },
  route = ROUTE,
  activeRoute = { href: 'mock', pointIndex: 0, pointTotal: 12 }
}: MockOptions = {}) {
  return {
    courseApi: {
      getCourse: async () => ({
        nextPoint: {
          position: { longitude: -78.635903, latitude: 26.517348 },
          type: 'Location'
        },
        activeRoute
      })
    },
    resourcesApi: {
      getResource: async () => route
    },
    getSelfPath: (key: string) => {
      if (key === 'navigation.course.calcValues') {
        const calcValues: Record<string, { value: number }> = {
          bearingTrue: { value: 0.1885 },
          bearingMagnetic: { value: 0.3392 }
        }
        if (distance !== undefined) calcValues.distance = { value: distance }
        return calcValues
      }
      if (key === 'navigation.position')
        return position === null ? undefined : { value: position }
      return undefined
    }
  }
}

function subConversions(app: any) {
  const [conversion] = createRaymarineNavigation(app, {})
  return conversion.conversions({})
}

// Decoded with display names, which the ts-pgns types don't have
function parse(messages: PGN[]): any[] {
  return messages.map((message) => {
    const pgn: any = parser.parseString(pgnToActisenseSerialFormat(message))
    delete pgn.description
    delete pgn.src
    delete pgn.timestamp
    delete pgn.input
    delete pgn.id
    return pgn
  })
}

describe('Raymarine navigation 130848/130918', function () {
  it('sends 130848 at once on an actual course change', async function () {
    const app = mockApp({
      activeRoute: { href: 'mock', pointIndex: 2, pointTotal: 12 }
    })
    const subs = subConversions(app)
    const onChange = subs[1].callback

    const messages = await onChange(
      { href: 'mock', pointIndex: 2, pointTotal: 12 },
      {
        position: { longitude: -78.635903, latitude: 26.517348 },
        type: 'Location'
      },
      null
    )

    const [pgn] = parse(messages)
    pgn.pgn.should.equal(130848)
    pgn.fields['Waypoint Name'].should.equal('Waypoint 3')
    pgn.fields['Waypoint Sequence'].should.equal('0003')
    pgn.fields['Distance to Waypoint'].should.equal(1915751)
  })

  it('sends 130848 with course values that come as v2 deltas', async function () {
    const app: any = mockApp()
    // The server keeps v2 deltas out of the tree
    const tree = app.getSelfPath
    app.getSelfPath = (key: string) =>
      key === 'navigation.course.calcValues' ? undefined : tree(key)
    const subs = subConversions(app)
    const [timer] = subs
    const latest = subs[subs.length - 1]

    latest.callback({
      updates: [
        {
          timestamp: new Date().toISOString(),
          values: [
            { path: 'navigation.course.calcValues.distance', value: 1000 },
            { path: 'navigation.course.calcValues.bearingTrue', value: 0.1885 }
          ]
        }
      ]
    })
    const messages = await timer.callback(app)

    const [pgn] = parse(messages)
    pgn.pgn.should.equal(130848)
    pgn.fields['Distance to Waypoint'].should.equal(1000)
  })

  it('sends 130918 on the last leg with course values that come as v2 deltas', async function () {
    const app: any = mockApp({
      activeRoute: { href: 'mock', pointIndex: 11, pointTotal: 12 }
    })
    // The server keeps v2 deltas out of the tree
    const tree = app.getSelfPath
    app.getSelfPath = (key: string) =>
      key === 'navigation.course.calcValues' ? undefined : tree(key)
    const subs = subConversions(app)
    const routeInfoTimer = subs[2]
    const latest = subs[subs.length - 1]

    latest.callback({
      updates: [
        {
          timestamp: new Date().toISOString(),
          values: [
            { path: 'navigation.course.calcValues.distance', value: 1000 },
            { path: 'navigation.course.calcValues.bearingTrue', value: 0.1885 }
          ]
        }
      ]
    })
    const messages = await routeInfoTimer.callback(app)

    const [pgn] = parse(messages)
    pgn.pgn.should.equal(130918)
    pgn.fields['Current Waypoint Name'].should.equal('Waypoint 12')
    chai
      .expect(pgn.fields['Distance, Position to Next Waypoint'])
      .to.equal(1000)
    chai
      .expect(pgn.fields['Bearing, Position to Next Waypoint, True'])
      .to.equal(0.1885)
  })

  it('sends 130918 at once on an actual course change', async function () {
    const app = mockApp()
    const subs = subConversions(app)
    const onChange = subs[3].callback

    const messages = await onChange(
      { href: 'mock', pointIndex: 0, pointTotal: 12 },
      {
        position: { longitude: -78.635903, latitude: 26.517348 },
        type: 'Location'
      },
      null
    )

    const [pgn] = parse(messages)
    pgn.pgn.should.equal(130918)
    pgn.fields['Current Waypoint Name'].should.equal('Waypoint 1')
    pgn.fields['Next Waypoint Name'].should.equal('Waypoint 2')
    pgn.fields['Distance, Position to Next Waypoint'].should.equal(374)
  })

  it('uses the next point in the route direction when reversed', async function () {
    const nextPosition = {
      longitude: ROUTE.feature.geometry.coordinates[10][0],
      latitude: ROUTE.feature.geometry.coordinates[10][1]
    }
    const app = mockApp({
      position: nextPosition,
      activeRoute: {
        href: 'mock',
        pointIndex: 0,
        pointTotal: 12,
        reverse: true
      }
    })
    const subs = subConversions(app)
    const onChange = subs[3].callback

    const messages = await onChange(
      { href: 'mock', pointIndex: 0, pointTotal: 12, reverse: true },
      nextPosition,
      null
    )

    const [pgn] = parse(messages)
    pgn.pgn.should.equal(130918)
    pgn.fields['Current Waypoint Sequence'].should.equal(1)
    pgn.fields['Next Waypoint Sequence'].should.equal(2)
    pgn.fields['Distance, Position to Next Waypoint'].should.equal(0)
    pgn.fields['Bearing, Current Waypoint to Next Waypoint, True'].should.equal(
      6.2151
    )
  })

  it('does not throw when the route resource is missing', async function () {
    const app = mockApp({ route: null })
    const subs = subConversions(app)
    const timer = subs[2].callback

    const messages = await timer(app)
    chai.expect(messages).to.equal(null)
  })
})
