export const variants = {
  SEED: { color: '#194a45', shape: 'circle' },
  A: { color: '#713928', shape: 'square' },
  B: { color: '#273e80', shape: 'diamond' }
} as const

export type Marker = keyof typeof variants

export function parseMarker(text: string): Marker {
  for (const marker of ['SEED', 'A', 'B'] as const) {
    if (text === marker + '\n') return marker
  }
  throw new Error('Expected an enrolled fixture variant and one newline')
}
