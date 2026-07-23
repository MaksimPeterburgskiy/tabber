import "dotenv/config";
import Fastify from "fastify";
import websocket from "@fastify/websocket";
import { healthRoutes } from "./routes/health";
import { syncRoutes } from "./routes/sync";
import { bootstrapRoutes } from "./routes/bootstrap";
import { resolveServerHost } from "./config";

const host = resolveServerHost(process.env.HOST);
const port = parseInt(process.env.PORT || "3000", 10);

async function main() {
  const fastify = Fastify({
    logger: true,
  });

  // Register WebSocket support
  await fastify.register(websocket);

  // Register routes
  await fastify.register(healthRoutes);
  await fastify.register(bootstrapRoutes);
  await fastify.register(syncRoutes);

  try {
    await fastify.listen({ host, port });
    console.log(`🚀 Tabber server running at http://${host}:${port}`);
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
}

main();
