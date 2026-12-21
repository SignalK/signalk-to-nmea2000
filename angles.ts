// canboatjs 4.0.0-beta.8 and later refuse a value outside its field's range
// (it used to write wrong bytes), and the PGN is then not sent at all. Signal
// K angles are not always in the range a PGN field takes: an apparent wind
// angle is -π..π, a heading or bearing from some sources is slightly below 0
// or computed past 2π. These wrap an angle in radians into the field's range.
// Anything that is not a finite number gives undefined: not available.

const TWO_PI = 2 * Math.PI

/** The angle in 0..2π, as a heading, course, bearing or wind angle takes. */
export function angle0To2Pi(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const wrapped = value % TWO_PI
  return wrapped < 0 ? wrapped + TWO_PI : wrapped
}

/** The angle in -π..π, as a variation, rudder angle or attitude takes. */
export function anglePlusMinusPi(value: unknown): number | undefined {
  const wrapped = angle0To2Pi(value)
  if (wrapped === undefined) return undefined
  return wrapped > Math.PI ? wrapped - TWO_PI : wrapped
}
