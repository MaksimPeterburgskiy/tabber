import type { FastifyInstance } from "fastify";
import { verifyToken } from "../auth";
import { TABBER_YJS_ROOT_DOC_NAME, tabberWorkspaceDocName } from "@tabber/shared";
import { getPersistedYjsUpdate } from "../yjs";

interface BootstrapQuery {
  workspaceId?: string;
  docName?: string;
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

      const { workspaceId, docName } = request.query;

      const resolvedDocName =
        docName?.trim() ||
        (workspaceId ? tabberWorkspaceDocName(workspaceId) : TABBER_YJS_ROOT_DOC_NAME);

      const update = await getPersistedYjsUpdate(resolvedDocName);
      return {
        docName: resolvedDocName,
        updateBase64: update ? Buffer.from(update).toString("base64") : null,
        serverTime: Date.now(),
      };
    }
  );
}

