import type { FastifyInstance } from "fastify";

export async function healthRoutes(fastify: FastifyInstance) {
  fastify.get("/health", async () => {
    return { status: "ok", timestamp: Date.now() };
  });

  fastify.get("/healthz", async () => {
    return { status: "ok" };
  });
}

