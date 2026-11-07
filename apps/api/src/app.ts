import sharedContainer, {
  disconnectSharedServices,
  initializeSharedServices,
} from "@shared/infrastructure/container.ts";
import { Server } from "@shared/infrastructure/server.ts";
import type { Logger } from "@shared/infrastructure/services/logger.ts";
import { envConfig } from "@shared/utils/config.ts";
import { tryCatch } from "@shared/utils/try-catch.ts";

const logger = sharedContainer.get<Logger>("Logger");
const SHUTDOWN_TIMEOUT_MS = 5000;
let shuttingDown = false;

async function shutdown(server: Server): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;

  const timeout = setTimeout(() => {
    logger.error("Application shutdown timed out.");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  const serverResult = await tryCatch(server.stop());
  const sharedServicesResult = await tryCatch(disconnectSharedServices());
  const failed = !(serverResult.isSuccess && sharedServicesResult.isSuccess);

  if (failed) {
    logger.error("Application shutdown failed.");
  }

  clearTimeout(timeout);
  process.exit(failed ? 1 : 0);
}

async function main(): Promise<void> {
  await initializeSharedServices();
  const server = new Server(envConfig().port);
  server.start();

  const handleShutdown = () => shutdown(server);
  process.on("SIGINT", handleShutdown);
  process.on("SIGTERM", handleShutdown);
}

main().catch(async () => {
  logger.error("Application startup failed.");
  await tryCatch(disconnectSharedServices());
  process.exit(1);
});
