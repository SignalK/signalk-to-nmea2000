import chai from 'chai'
chai.should()
const assert: Chai.AssertStatic = chai.assert
import sinon from 'sinon'
import _ from 'lodash'
import { FromPgn, pgnToActisenseSerialFormat } from '@canboat/canboatjs'
import { angle0To2Pi, anglePlusMinusPi } from '../angles'

const Sk2n2K = require('../dist')
const Server = require('signalk-server/dist/')

// canboatjs 4.0.0-beta.8 and later throw on a value outside its field's
// range, and the plugin then drops the PGN. These check that values Signal K
// can have, but a PGN field cannot, are brought into range or sent as not
// available, and that the PGN still goes out.

const TWO_PI = 2 * Math.PI
const parser = new FromPgn({ useCamel: false })

describe('angles', function () {
  it('wraps into 0..2π', function () {
    angle0To2Pi(0)!.should.equal(0)
    angle0To2Pi(1)!.should.equal(1)
    angle0To2Pi(-0.5)!.should.be.closeTo(TWO_PI - 0.5, 1e-12)
    angle0To2Pi(-Math.PI)!.should.be.closeTo(Math.PI, 1e-12)
    angle0To2Pi(TWO_PI + 0.1)!.should.be.closeTo(0.1, 1e-12)
    angle0To2Pi(-7)!.should.be.closeTo(4 * Math.PI - 7, 1e-12)
  })

  it('wraps into -π..π', function () {
    anglePlusMinusPi(0.5)!.should.equal(0.5)
    anglePlusMinusPi(-0.5)!.should.be.closeTo(-0.5, 1e-12)
    anglePlusMinusPi(4)!.should.be.closeTo(4 - TWO_PI, 1e-12)
    anglePlusMinusPi(-4)!.should.be.closeTo(TWO_PI - 4, 1e-12)
  })

  it('gives undefined for what is not a finite number', function () {
    for (const value of [NaN, Infinity, -Infinity, null, undefined, '1']) {
      assert.isUndefined(angle0To2Pi(value))
      assert.isUndefined(anglePlusMinusPi(value))
    }
  })
})

describe('angle conversions with values outside the field range', function () {
  const app: any = {
    debug: () => {},
    getSelfPath: () => undefined,
    getPath: () => undefined
  }

  // The module, the callback's input, the field and the value it decodes to
  const cases: [string, unknown[], string, number][] = [
    ['heading', [-0.1, 0.1], 'Heading', TWO_PI - 0.1],
    ['heading', [TWO_PI + 0.1, 0.1], 'Heading', 0.1],
    ['heading', [1, 4], 'Variation', 4 - TWO_PI],
    ['trueheading', [-0.1], 'Heading', TWO_PI - 0.1],
    ['cogSOG', [-0.1, 2], 'COG', TWO_PI - 0.1],
    ['cogSOG', [7, 2], 'COG', 7 - TWO_PI],
    ['wind', [-Math.PI, 3], 'Wind Angle', Math.PI],
    ['wind', [7, 3], 'Wind Angle', 7 - TWO_PI],
    ['windTrueGround', [7, 3], 'Wind Angle', 7 - TWO_PI],
    ['windTrueWater', [-7, 3], 'Wind Angle', 4 * Math.PI - 7],
    ['leeway', [4], 'Leeway Angle', 4 - TWO_PI],
    ['setdrift', [null, -0.2, undefined, 0.5], 'Set', TWO_PI - 0.2],
    ['attitude', [{ yaw: 4, pitch: -4, roll: 0.1 }], 'Yaw', 4 - TWO_PI],
    ['attitude', [{ yaw: 4, pitch: -4, roll: 0.1 }], 'Pitch', TWO_PI - 4]
  ]

  cases.forEach(([module, input, field, expected]) => {
    it(`${module} ${JSON.stringify(input)} sends ${field} ${expected.toFixed(4)}`, function () {
      const conversion = require(`../dist/conversions/${module}`)(app, {})
      const pgns: any[] = conversion.callback(...input)
      assert.lengthOf(pgns, 1)
      const line = pgnToActisenseSerialFormat(pgns[0])!
      const decoded: any = parser.parseString(line)
      decoded.fields[field].should.be.closeTo(expected, 1e-4)
    })
  })

  it('rudder -4 sends Position 2π - 4', function () {
    const conversions = require('../dist/conversions/rudder')(app, {})
    const rudder = [conversions].flat()[0]
    const sub = rudder.conversions({ RUDDER: { instance: 0 } })[0]
    const pgns: any[] = sub.callback(-4)
    const decoded: any = parser.parseString(
      pgnToActisenseSerialFormat(pgns[0])!
    )
    decoded.fields.Position.should.be.closeTo(TWO_PI - 4, 1e-4)
  })
})

describe('Navigation data 129284 with values outside the field range', function () {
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

  async function sent129284(values: Record<string, unknown>) {
    const app = new Server().app
    app.providerStatistics = []
    app.debug = () => {}
    const errors: string[] = []
    app.error = (msg: string) => errors.push(msg)
    app.getSelfPath = (aPath: string) => _.get(app.signalk.self, aPath)
    app.courseApi = {
      getCourse: async () => ({
        nextPoint: app.getSelfPath('navigation.course.nextPoint')?.value,
        activeRoute: app.getSelfPath('navigation.course.activeRoute')?.value
      })
    }
    const sent: any[] = []
    app.on('nmea2000out', (line: string) => sent.push(parser.parseString(line)))

    const sk2n2k = new Sk2n2K(app)
    sk2n2k.start({ navigationdata: { enabled: true } })
    send(app, {
      'navigation.course.nextPoint': {
        type: 'Location',
        position: { latitude: 32.0631296, longitude: -75.487264 }
      }
    })
    send(app, values)
    for (let i = 0; i < 30; i++) {
      clock.tick(100)
      await flush()
    }
    sk2n2k.stop()
    errors.should.deep.equal([])
    const pgn = sent.filter((p) => p.pgn === 129284).pop()
    assert.exists(pgn, '129284 is sent')
    return pgn.fields
  }

  it('wraps a bearing below 0', async function () {
    const fields = await sent129284({
      'navigation.course.calcValues.distance': 1000,
      'navigation.course.calcValues.bearingTrue': -0.1,
      'navigation.course.calcValues.bearingTrackTrue': 7,
      'navigation.course.calcValues.velocityMadeGood': 4
    })
    fields['Bearing, Position to Destination Waypoint'].should.be.closeTo(
      TWO_PI - 0.1,
      1e-4
    )
    fields['Bearing, Origin to Destination Waypoint'].should.be.closeTo(
      7 - TWO_PI,
      1e-4
    )
  })

  it('leaves out an ETA past what the date field holds', async function () {
    const fields = await sent129284({
      'navigation.course.calcValues.distance': 1e7,
      'navigation.course.calcValues.bearingTrue': 1,
      'navigation.course.calcValues.velocityMadeGood': 1e-6
    })
    fields['Distance to Waypoint'].should.equal(1e7)
    assert.notProperty(fields, 'ETA Date')
    assert.notProperty(fields, 'ETA Time')
  })

  it('sends a closing velocity that is not a number as not available', async function () {
    const fields = await sent129284({
      'navigation.course.calcValues.distance': 1000,
      'navigation.course.calcValues.bearingTrue': 1,
      'navigation.course.calcValues.velocityMadeGood': NaN
    })
    fields['Distance to Waypoint'].should.equal(1000)
    assert.notProperty(fields, 'Waypoint Closing Velocity')
  })
})

// Output is emitted from promise callbacks
const flush = () => new Promise((resolve) => setImmediate(resolve))

function send(app: any, values: Record<string, unknown>) {
  app.handleMessage('testInput', {
    updates: [
      {
        values: Object.entries(values).map(([path, value]) => ({ path, value }))
      }
    ]
  })
}
