// The key of the page's own Find. Apart from find.ts: the conversation's view listens
// for it, and the matching comes with the bar.

// Whether the find key is the page's: the platform's key (Cmd+F on a Mac,
// Ctrl+F elsewhere), pressed in the conversation's pane or in no field of
// another place. A terminal and an editor keep their own Ctrl+F, and on a Mac
// Ctrl+F stays the text fields' (it moves the caret).
export function findKey(e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }, mac: boolean): boolean {
  if (e.key.toLowerCase() !== "f" || e.altKey || e.shiftKey) return false;
  return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}
