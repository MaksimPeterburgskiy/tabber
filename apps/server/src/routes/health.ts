import type { FastifyInstance } from "fastify";
import { getYjsHealthStats } from "../yjs";

export async function healthRoutes(fastify: FastifyInstance) {
  fastify.get("/health", async () => {
    return { status: "ok", timestamp: Date.now() };
  });

  fastify.get("/healthz", async () => {
    return { status: "ok", yjs: getYjsHealthStats() };
  });
}

