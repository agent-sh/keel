// Before the first send there is no session draft. Store one row per attachment
// in this app profile. The generated keys keep selection order, and the id
// index lets a send release just its own rows while another draft is being typed.
import { fileAttachment, type Attachment } from "./images.ts";

type StoredFile = Omit<Attachment, "url">;
const dropEvent = "keel:new-draft-drop";
let opening: Promise<IDBDatabase> | undefined;
function database() {
  if (!opening) opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("keel-new-draft-files", 1);
    request.onupgradeneeded = () => {
      const files = request.result.createObjectStore("files", { autoIncrement: true });
      files.createIndex("id", "id", { unique: true });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch((error) => { opening = undefined; throw error; });
  return opening;
}

function attached(row: StoredFile): Attachment {
  return row.file ? fileAttachment(row.file, row.id) : { ...row, url: `data:${row.media_type};base64,${row.data}` };
}
function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
export async function newDraftFiles(): Promise<Attachment[]> {
  const db = await database();
  const rows: StoredFile[] = await result(db.transaction("files").objectStore("files").getAll());
  return rows.map(attached);
}
export async function newDraftFile(id: string): Promise<Attachment | null> {
  const db = await database();
  const row: StoredFile | undefined = await result(db.transaction("files").objectStore("files").index("id").get(id));
  return row ? attached(row) : null;
}
function committed(tx: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("The draft write was interrupted."));
  });
}
export async function keepNewDraftFile(a: Attachment) {
  const db = await database();
  const tx = db.transaction("files", "readwrite", { durability: "strict" });
  // The preview URL is specific to the document that made it. Save the image
  // data once. An uploaded document already has a stable daemon reference.
  const { url, ...row } = a;
  tx.objectStore("files").add(row);
  await committed(tx);
}
export async function dropNewDraftFiles(ids: string[]) {
  if (!ids.length) return;
  const db = await database();
  const tx = db.transaction("files", "readwrite", { durability: "strict" });
  const files = tx.objectStore("files");
  const index = files.index("id");
  for (const id of ids) {
    const key = index.getKey(id);
    key.onsuccess = () => { if (key.result !== undefined) files.delete(key.result); };
  }
  await committed(tx);
  // Other open boxes may have restored this same file. Release it there too.
  const channel = typeof BroadcastChannel !== "undefined" && new BroadcastChannel(dropEvent);
  if (channel) { channel.postMessage(ids); channel.close(); }
  window.dispatchEvent(new CustomEvent(dropEvent, { detail: ids }));
}

export function onNewDraftDrop(remove: (ids: string[]) => void) {
  const local = (event: Event) => remove((event as CustomEvent<string[]>).detail);
  window.addEventListener(dropEvent, local);
  const channel = typeof BroadcastChannel !== "undefined" && new BroadcastChannel(dropEvent);
  if (channel) channel.onmessage = (event) => remove(event.data);
  return () => { if (channel) channel.close(); window.removeEventListener(dropEvent, local); };
}
