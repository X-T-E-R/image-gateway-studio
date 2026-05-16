import { describe, expect, it } from 'vitest'
import { buildTaskGridSelection, getSelectionRect, type TaskGridCardRect } from './taskGridSelection'

const cards: TaskGridCardRect[] = [
  { id: 'a', left: 0, right: 100, top: 0, bottom: 100 },
  { id: 'b', left: 120, right: 220, top: 0, bottom: 100 },
  { id: 'c', left: 0, right: 100, top: 120, bottom: 220 },
]

describe('task grid drag selection', () => {
  it('selects cards intersecting the drag rectangle', () => {
    const rect = getSelectionRect({ pageX: 10, pageY: 10 }, { pageX: 130, pageY: 90 })

    expect(buildTaskGridSelection(rect, cards, [])).toEqual(['a', 'b'])
  })

  it('toggles initially selected cards that intersect and keeps selected cards outside the drag', () => {
    const rect = getSelectionRect({ pageX: 10, pageY: 10 }, { pageX: 130, pageY: 90 })

    expect(buildTaskGridSelection(rect, cards, ['a', 'c'])).toEqual(['c', 'b'])
  })

  it('handles reverse drag coordinates', () => {
    const rect = getSelectionRect({ pageX: 130, pageY: 90 }, { pageX: 10, pageY: 10 })

    expect(buildTaskGridSelection(rect, cards, [])).toEqual(['a', 'b'])
  })
})

