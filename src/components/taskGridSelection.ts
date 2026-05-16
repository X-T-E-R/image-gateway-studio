export interface TaskGridCardRect {
  id: string
  left: number
  right: number
  top: number
  bottom: number
}

export interface TaskGridSelectionRect {
  minX: number
  maxX: number
  minY: number
  maxY: number
}

export const getSelectionRect = (
  start: { pageX: number; pageY: number },
  current: { pageX: number; pageY: number },
): TaskGridSelectionRect => ({
  minX: Math.min(start.pageX, current.pageX),
  maxX: Math.max(start.pageX, current.pageX),
  minY: Math.min(start.pageY, current.pageY),
  maxY: Math.max(start.pageY, current.pageY),
})

export const buildTaskGridSelection = (
  selectionRect: TaskGridSelectionRect,
  cardRects: TaskGridCardRect[],
  initialSelection: string[],
) => {
  const nextSelected = new Set(initialSelection)
  const initiallySelected = new Set(initialSelection)

  for (const card of cardRects) {
    if (card.bottom <= selectionRect.minY) continue
    if (card.top >= selectionRect.maxY) break

    const isIntersecting =
      selectionRect.minX < card.right &&
      selectionRect.maxX > card.left &&
      selectionRect.minY < card.bottom &&
      selectionRect.maxY > card.top

    if (isIntersecting) {
      if (initiallySelected.has(card.id)) {
        nextSelected.delete(card.id)
      } else {
        nextSelected.add(card.id)
      }
    } else if (!initiallySelected.has(card.id)) {
      nextSelected.delete(card.id)
    }
  }

  return Array.from(nextSelected)
}

