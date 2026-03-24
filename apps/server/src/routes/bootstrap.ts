import type { FastifyInstance } from "fastify";
import * as Y from "yjs";
import { verifyToken } from "../auth";
import { TABBER_YJS_ROOT_DOC_NAME, tabberWorkspaceDocName } from "@tabber/shared";
import { getPersistedYjsUpdate } from "../yjs";

interface BootstrapQuery {
  workspaceId?: string;
  docName?: string;
  stateVectorBase64?: string;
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

      const { workspaceId, docName, stateVectorBase64 } = request.query;

      const resolvedDocName =
        docName?.trim() ||
        (workspaceId ? tabberWorkspaceDocName(workspaceId) : TABBER_YJS_ROOT_DOC_NAME);

      const persistedUpdate = await getPersistedYjsUpdate(resolvedDocName);
      let update = persistedUpdate;

      if (persistedUpdate && stateVectorBase64) {
        try {
          const stateVector = new Uint8Array(Buffer.from(stateVectorBase64, "base64"));
          update = Y.diffUpdate(persistedUpdate, stateVector);
        } catch {
          update = persistedUpdate;
        }
      }

      return {
        docName: resolvedDocName,
        updateBase64: update ? Buffer.from(update).toString("base64") : null,
        serverTime: Date.now(),
      };
    }
  );
}
