import { listBuckets, type BucketInfo, type Connection } from "./tauri";
import { useAppStore } from "@/store/app-store";

// The sidebar and bucket grid mount together. Share only requests made for
// the same profile instance. An edit replaces the instance but retains its ID.
const pending = new WeakMap<Connection, Promise<BucketInfo[]>>();

export function loadConnectionBuckets(connection: Connection) {
  const existing = pending.get(connection);
  if (existing) return existing;
  const request = listBuckets(connection.id)
    .then((list) => {
      const state = useAppStore.getState();
      if (state.connections.includes(connection)) {
        state.setBuckets(connection.id, list);
      }
      return list;
    })
    .finally(() => pending.delete(connection));
  pending.set(connection, request);
  return request;
}
