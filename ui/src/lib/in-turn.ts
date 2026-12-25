// Saves of a value the daemon stores whole (a list in the settings), one after another: each is built when its
// turn comes, from what the one before it left. Two presses in one answer's time would else send two lists made
// from the same page, and the second would undo the first.
export function inTurn() {
  let last: Promise<unknown> = Promise.resolve();
  return <T,>(run: () => Promise<T>): Promise<T> => {
    const p = last.then(run);
    last = p.catch(() => {}); // (a refused save is its caller's to show; the next one goes on)
    return p;
  };
}

// The item of a row, found again in a list that may have changed since the row was drawn.
const at = <T,>(list: T[], item: T) => list.findIndex((x) => JSON.stringify(x) === JSON.stringify(item));
// (A second press while the first save is out finds its item there already.)
export const adding = <T,>(list: T[], item: T): T[] => (at(list, item) < 0 ? [...list, item] : list);
export const without = <T,>(list: T[], item: T): T[] => { const i = at(list, item); return list.filter((_, k) => k !== i); };
export const moveUp = <T,>(list: T[], item: T): T[] => { const i = at(list, item); return i < 1 ? list : [...list.slice(0, i - 1), item, list[i - 1]!, ...list.slice(i + 1)]; };
