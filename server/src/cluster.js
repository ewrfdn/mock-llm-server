import cluster from "node:cluster";
import { config } from "./config.js";
import { logger } from "./logger.js";
import { ensureBootstrapKey, seedDemoModels } from "./db/seed.js";
import { closeDatabase } from "./db/index.js";

const workers = config.workers;
let shuttingDown = false;
let workerSeq = 0;

function forkWorker() {
  workerSeq += 1;
  const index = workerSeq;
  const worker = cluster.fork({
    MOCK_LLM_CLUSTER_WORKER: "1",
    MOCK_LLM_WORKER_INDEX: String(index),
  });
  worker.on("online", () => logger.info(`worker ${index} 已启动`, { pid: worker.process.pid }));
  return worker;
}

function relay(message) {
  if (!message || typeof message !== "object") return;
  if (message.type !== "cache:clear" && message.type !== "cache:model") return;
  for (const worker of Object.values(cluster.workers || {})) {
    if (!worker?.isConnected()) continue;
    try {
      worker.send(message);
    } catch {
      /* worker 可能正在退出 */
    }
  }
}

async function main() {
  // 初始化只做一次，避免每个 worker 同时迁移/写入演示数据。
  seedDemoModels();
  const bootstrap = ensureBootstrapKey();

  logger.info(`Mock LLM Server v${config.version} 集群模式启动，workers=${workers}`);
  if (bootstrap) {
    logger.info(`首次启动，已生成管理 Key（同时写入 ${bootstrap.file}）：`);
    logger.info(bootstrap.token);
    logger.info("请用该 Key 登录管理台；数据库只保存哈希，登录后可再创建更多 Key。");
  }

  cluster.on("message", (_worker, message) => relay(message));
  cluster.on("exit", (worker, code, signal) => {
    if (shuttingDown) return;
    logger.warn(`worker ${worker.process?.pid ?? "?"} 退出`, { code, signal });
    setTimeout(() => {
      if (!shuttingDown) forkWorker();
    }, 500).unref?.();
  });

  for (let index = 0; index < workers; index += 1) forkWorker();

  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`收到 ${signal}，正在关闭 ${workers} 个 worker...`);
    const active = Object.values(cluster.workers || {});
    const forceTimer = setTimeout(() => {
      for (const worker of active) {
        try {
          worker.process.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }
    }, 15_000);
    forceTimer.unref?.();

    await Promise.all(
      active.map(
        (worker) =>
          new Promise((resolve) => {
            if (!worker.isConnected()) {
              resolve();
              return;
            }
            worker.once("exit", resolve);
            try {
              worker.process.kill("SIGTERM");
            } catch {
              resolve();
            }
          }),
      ),
    );
    clearTimeout(forceTimer);
    closeDatabase();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("unhandledRejection", (reason) => logger.error("未处理的 Promise 拒绝", reason));
  process.on("uncaughtException", (error) => logger.error("未捕获异常", error));
}

if (cluster.isPrimary) {
  main().catch((error) => {
    logger.error("集群启动失败", error);
    process.exit(1);
  });
} else {
  // cluster.fork() 默认会重新执行当前入口文件；Worker 必须转去启动 HTTP 服务。
  import("./index.js").catch((error) => {
    logger.error("Worker 启动失败", error);
    process.exit(1);
  });
}
