import { describe, expect, it } from 'vitest'

import {
  AVATAR_SHAPES,
  EYE_MOODS,
  eyePlacements,
  eyeTransform,
  facePose
} from '../../../web/src/lib/face-geometry'

describe('settled mobile poses', () => {
  it('draws two capsule eyes for every activity and keeps the outlines the web app draws', () => {
    expect(AVATAR_SHAPES).toHaveLength(19)
    for (const mood of Object.keys(EYE_MOODS) as (keyof typeof EYE_MOODS)[]) {
      const eyes = eyePlacements(mood)
      expect(eyes).toHaveLength(2)
      expect(eyes.every(eye => eye.sx > 0 && eye.sy > 0)).toBe(true)
      expect(eyeTransform(eyes[0]!)).toMatch(/^translate\(.+\) scale\(.+\) rotate\(.+\)$/)
      expect(facePose(mood)).toMatch(/^translate\(/)
    }
    expect(eyePlacements('sleeping')[0]!.sy).toBeLessThan(eyePlacements('idle')[0]!.sy)
    expect(eyePlacements('writing')[0]!.y).toBeGreaterThan(eyePlacements('thinking')[0]!.y)
  })
})
