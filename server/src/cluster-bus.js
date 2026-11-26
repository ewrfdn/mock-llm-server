import cluster from "node:cluster";

/**
 * Worker 给 Primary 发消息；单进程模式下是安全的空操作。
 */
export function sendToPrimary(message) {
  if (!cluster.isWorker || !process.connected) return;
  try {
    process.send(message);
  } catch {
    /* 主进程正在退出时忽略 */
  }
}

/**
 * Primary 向所有 Worker 广播；Worker 调用时自动转发给 Primary。
 */
export function broadcastToWorkers(message) {
  if (!cluster.isPrimary) {
    sendToPrimary(message);
    return;
  }
  for (const worker of Object.values(cluster.workers || {})) {
    if (!worker?.isConnected()) continue;
    try {
      worker.send(message);
    } catch {
      /* worker 可能刚退出 */
    }
  }
}

export function onClusterMessage(handler) {
  if (!cluster.isWorker) return;
  process.on("message", (message) => {
    if (message && typeof message === "object") handler(message);
  });
}
