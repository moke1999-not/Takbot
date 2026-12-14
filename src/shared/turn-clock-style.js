export const DEFAULT_TURN_CLOCK_STYLE = 'orbit'

export const TURN_CLOCK_STYLES = [
  [DEFAULT_TURN_CLOCK_STYLE, 'Orbiting star'],
  ['ring', 'Animated ring'],
  ['text', 'Text only'],
  ['custom', 'Custom image'],
]

export const isTurnClockStyle = value => TURN_CLOCK_STYLES.some(([id]) => id === value)

export function turnClockStyleOf(prefs) {
  const style = prefs?.turnClockStyle
  return isTurnClockStyle(style) && (style !== 'custom' || prefs.turnClockImage) ? style : DEFAULT_TURN_CLOCK_STYLE
}