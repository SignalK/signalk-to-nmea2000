import chai from 'chai'
chai.should()
import sinon from 'sinon'
import _ from 'lodash'
import { FromPgn } from '@canboat/canboatjs'

const Sk2n2K = require('../dist')
const Server = require('signalk-server/dist/')

describe('Navigation data 129284', function () {
  let clock: sinon.SinonFakeTimers

  beforeEach(function () {
    clock = sinon.useFakeTimers({
      toFake: [
        'Date',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval'
      ]
    })
  })

  afterEach(function () {
    clock.restore()
  })

  it('keeps the destination position while the course values update', async function () {
    const app = new Server().app
    app.providerStatistics = []
    app.debug = () => {}
    // A bare server app lacks the plugin app's data access. The conversion
    // reads the calculated values from a subscription and the Signal K tree,
    // and the destination from the Course API, so provide the tree and the
    // Course API as the plugin app would.
    app.getSelfPath = (aPath: string) => _.get(app.signalk.self, aPath)
    app.courseApi = {
      getCourse: async () => ({
        nextPoint: app.getSelfPath('navigation.course.nextPoint')?.value,
        activeRoute: app.getSelfPath('navigation.course.activeRoute')?.value
      })
    }
    // Decoded with display names, which the ts-pgns types don't have
    const sent: any[] = []
    const parser = new FromPgn({ useCamel: false })
    app.on('nmea2000out', (line: string) => sent.push(parser.parseString(line)))

    const sk2n2k = new Sk2n2K(app)
    sk2n2k.start({ navigationdata: { enabled: true } })

    // The Course API sends nextPoint when the destination is set, not again.
    send(app, {
      'navigation.course.nextPoint': {
        type: 'Location',
        position: { latitude: 32.0631296, longitude: -75.487264 }
      }
    })
    const courseValues = (distance: number) => ({
      'navigation.course.calcValues.distance': distance,
      'navigation.course.calcValues.bearingTrue': 1.23,
      'navigation.course.calcValues.bearingTrackTrue': 3.1,
      'navigation.course.calcValues.velocityMadeGood': 4
    })
    send(app, courseValues(1000))
    clock.tick(20)
    await flush()

    clock.tick(15000)
    send(app, courseValues(940))
    clock.tick(20)
    await flush()

    const last = sent.filter((p) => p.pgn === 129284).pop().fields
    last['Distance to Waypoint'].should.equal(940)
    last['Destination Latitude'].should.equal(32.0631296)
    last['Destination Longitude'].should.equal(-75.487264)
    sk2n2k.stop()
  })

  it('sends the course values that come as v2 deltas', async function () {
    const app = new Server().app
    app.providerStatistics = []
    app.debug = () => {}
    app.getSelfPath = (aPath: string) => _.get(app.signalk.self, aPath)
    app.courseApi = {
      getCourse: async () => ({
        nextPoint: {
          type: 'Location',
          position: { latitude: 32.0631296, longitude: -75.487264 }
        }
      })
    }
    const sent: any[] = []
    const parser = new FromPgn({ useCamel: false })
    app.on('nmea2000out', (line: string) => sent.push(parser.parseString(line)))
    const navigationData = () => sent.filter((p) => p.pgn === 129284)

    const sk2n2k = new Sk2n2K(app)
    sk2n2k.start({ navigationdata: { enabled: true } })

    // @signalk/course-provider sends the calculated values as v2 deltas,
    // which the server keeps out of the tree
    send(
      app,
      {
        'navigation.course.calcValues.distance': 1000,
        'navigation.course.calcValues.bearingTrue': 1.23,
        'navigation.course.calcValues.bearingTrackTrue': 3.1,
        'navigation.course.calcValues.velocityMadeGood': 4
      },
      'v2'
    )
    clock.tick(20)
    await flush()
    chai
      .expect(app.getSelfPath('navigation.course.calcValues'))
      .to.equal(undefined)

    clock.tick(1000)
    await flush()
    navigationData().length.should.be.greaterThan(0)
    const fields = navigationData().pop().fields
    fields['Distance to Waypoint'].should.equal(1000)
    fields['Bearing, Position to Destination Waypoint'].should.equal(1.23)

    // Sent every second while the values are fresh; values that stop coming
    // expire as the tree's do
    const before = navigationData().length
    await clock.tickAsync(8000)
    navigationData().length.should.be.greaterThan(before)
    await clock.tickAsync(2000)
    const count = navigationData().length
    await clock.tickAsync(3000)
    navigationData().length.should.equal(count)
    sk2n2k.stop()
  })

  it('leaves repeating the course change 129284 to its timer, not the resend option', async function () {
    const app = new Server().app
    app.providerStatistics = []
    app.debug = () => {}
    app.getSelfPath = (aPath: string) => _.get(app.signalk.self, aPath)
    app.courseApi = {
      getCourse: async () => ({
        nextPoint: app.getSelfPath('navigation.course.nextPoint')?.value
      })
    }
    const sent: { at: number; distance: number }[] = []
    const parser = new FromPgn({ useCamel: false })
    app.on('nmea2000out', (line: string) => {
      const pgn: any = parser.parseString(line)
      if (pgn.pgn === 129284)
        sent.push({
          at: Date.now(),
          distance: pgn.fields['Distance to Waypoint']
        })
    })

    const sk2n2k = new Sk2n2K(app)
    sk2n2k.start({
      navigationdata: { enabled: true, resend: 0.1, resendTime: 30 }
    })
    // The fake clock starts at 0, which counts as just after a course change
    await clock.tickAsync(5000)
    const courseValues = (distance: number) => ({
      'navigation.course.calcValues.distance': distance,
      'navigation.course.calcValues.bearingTrue': 1.23,
      'navigation.course.calcValues.velocityMadeGood': 4
    })
    send(app, courseValues(1000))
    send(app, {
      'navigation.course.nextPoint': {
        type: 'Location',
        position: { latitude: 32.0631296, longitude: -75.487264 }
      }
    })
    await clock.tickAsync(20)
    sent.should.have.length(1)
    sent[0].distance.should.equal(1000)

    // The timer keeps sending the newer distance; the course change's is not
    // repeated
    send(app, courseValues(900))
    const updatedAt = Date.now()
    await clock.tickAsync(3000)
    const after = sent.filter((s) => s.at > updatedAt)
    after.length.should.be.greaterThan(1)
    after.forEach((s) => s.distance.should.equal(900))

    // Values that stop coming expire, and nothing repeats them
    await clock.tickAsync(12000)
    const expiredAt = Date.now()
    await clock.tickAsync(20000)
    sent.filter((s) => s.at > expiredAt).should.deep.equal([])
    sk2n2k.stop()
  })
})

// Output is emitted from promise callbacks
const flush = () => new Promise((resolve) => setImmediate(resolve))

function send(app: any, values: Record<string, unknown>, skVersion?: string) {
  app.handleMessage(
    'testInput',
    {
      updates: [
        {
          values: Object.entries(values).map(([path, value]) => ({
            path,
            value
          }))
        }
      ]
    },
    skVersion
  )
}
