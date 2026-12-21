import { PGN_130306 } from '@canboat/ts-pgns'
import { App, Plugin, Conversion } from '../types'
import { angle0To2Pi } from '../angles'
import { NAVIGATION_TIMEOUT } from '../timeouts'

module.exports = (app: App, plugin: Plugin): Conversion => {
  return {
    title: 'Wind True over water (130306)',
    optionKey: 'WIND_TRUE',
    keys: ['environment.wind.angleTrueWater', 'environment.wind.speedTrue'],
    timeouts: [NAVIGATION_TIMEOUT, NAVIGATION_TIMEOUT],
    callback: (angle: number, speed: number): PGN_130306[] | undefined => {
      try {
        return [
          new PGN_130306({
            windSpeed: speed,
            windAngle: angle0To2Pi(angle),
            reference: 3
          })
        ]
      } catch (err) {
        console.error(err)
      }
    },
    tests: [
      {
        input: [2.0944, 1.2],
        expected: [
          {
            pgn: 130306,
            dst: 255,
            prio: 2,
            fields: {
              'Wind Speed': 1.2,
              'Wind Angle': 2.0944,
              Reference: 'True (boat referenced)'
            }
          }
        ]
      },
      {
        input: [-2.0944, 1.5],
        expected: [
          {
            pgn: 130306,
            dst: 255,
            prio: 2,
            fields: {
              'Wind Speed': 1.5,
              'Wind Angle': 4.1888,
              Reference: 'True (boat referenced)'
            }
          }
        ]
      }
    ]
  }
}
