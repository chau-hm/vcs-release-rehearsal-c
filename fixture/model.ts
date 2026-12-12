export const variants = {
  SEED: { color: '#194a45', shape: 'circle' },
  A: { color: '#713928', shape: 'square' },
  B: { color: '#273e80', shape: 'diamond' }
} as const

export type Marker = keyof typeof variants

export function parseMarker(text: string): Marker {
  const label = text.slice(0, -1)
  if (!text.endsWith('\n') || !label || /[^A-Za-z]/.test(label)) {
    throw new Error('Fixture marker must be one ASCII label with exactly one LF')
  }
  if (!Object.hasOwn(variants, label)) throw new Error('Unenrolled fixture variant')
  return label as Marker
}
