import { useSyncExternalStore } from "react";
import type { Connection, ConnectionStatus } from "./connection.js";

export function useConnection(conn: Connection): ConnectionStatus {
  return useSyncExternalStore(
    (cb) => conn.subscribe(cb),
    () => conn.current(),
  );
}
