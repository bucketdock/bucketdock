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
    .catch((error) => {
      // A failed refresh must not leave the sidebar's old rows actionable.
      // Leave initial failures uncached so the pane can retry the request.
      const state = useAppStore.getState();
      if (state.connections.includes(connection) && state.buckets[connection.id]) {
        state.setBuckets(connection.id, []);
      }
      throw error;
    })
    .finally(() => pending.delete(connection));
  pending.set(connection, request);
  return request;
}

export function selectListedBucket(connection: Connection, bucket: BucketInfo) {
  const state = useAppStore.getState();
  if (state.selectedConnectionId === connection.id &&
      state.connections.includes(connection) &&
      state.buckets[connection.id]?.includes(bucket)) {
    state.selectBucket(bucket.name);
  }
}
