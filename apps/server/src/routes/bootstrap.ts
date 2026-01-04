import type { FastifyInstance } from "fastify";
import { verifyToken } from "../auth";

interface BootstrapQuery {
  workspaceId?: string;
  since?: string;
}

export async function bootstrapRoutes(fastify: FastifyInstance) {
  fastify.get<{ Querystring: BootstrapQuery }>(
    "/bootstrap",
    async (request, reply) => {
      // Verify auth token
      const token = request.headers.authorization?.replace("Bearer ", "");
      if (!verifyToken(token)) {
        return reply.code(401).send({ error: "Unauthorized" });
      }

      const { workspaceId, since } = request.query;

      if (!workspaceId) {
        return reply.code(400).send({ error: "workspaceId is required" });
      }

      const sinceTimestamp = since ? parseInt(since, 10) : 0;

      // TODO: Implement actual bootstrap logic with database
      // For now, return empty state
      return {
        workspaceId,
        since: sinceTimestamp,
        changes: [],
        serverTime: Date.now(),
      };
    }
  );
}

