import type { FastifyInstance } from "fastify";
import { getYjsActiveHealthStats, getYjsHealthStats } from "../yjs";
import { areServerTestHooksEnabled, getServerDiagnosticsSnapshot } from "../diagnostics";
import { verifyToken } from "../auth";

export async function healthRoutes(fastify: FastifyInstance) {
  fastify.get("/health", async () => {
    return { status: "ok", timestamp: Date.now() };
  });

  fastify.get<{ Querystring: { metrics?: string } }>("/healthz", async (request, reply) => {
    const includeMetrics = request.query.metrics === "1";

    if (includeMetrics) {
      const token = request.headers.authorization?.replace("Bearer ", "");
      if (!verifyToken(token)) {
        return reply.code(401).send({ error: "Unauthorized" });
      }
    }

    return {
      status: "ok",
      yjs: includeMetrics ? await getYjsHealthStats({ includeDocuments: true }) : getYjsActiveHealthStats(),
      metrics: includeMetrics && areServerTestHooksEnabled() ? getServerDiagnosticsSnapshot() : undefined,
    };
  });
}
