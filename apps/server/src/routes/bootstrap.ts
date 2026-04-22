import type { FastifyInstance } from "fastify";
import { verifyToken } from "../auth";
import { elapsedHighResMs, highResNowMs, TABBER_YJS_ROOT_DOC_NAME, tabberWorkspaceDocName } from "@tabber/shared";
import { getLatestYjsUpdate } from "../yjs";
import { profileServerDiagnosticStep, recordServerDiagnostic } from "../diagnostics";
import { selectBootstrapUpdate } from "../bootstrap";

interface BootstrapQuery {
  workspaceId?: string;
  docName?: string;
  stateVectorBase64?: string;
}

export async function bootstrapRoutes(fastify: FastifyInstance) {
  fastify.get<{ Querystring: BootstrapQuery }>(
    "/bootstrap",
    async (request, reply) => {
      const startedAt = highResNowMs();

      // Verify auth token
      const token = request.headers.authorization?.replace("Bearer ", "");
      if (!verifyToken(token)) {
        return reply.code(401).send({ error: "Unauthorized" });
      }

      const { workspaceId, docName, stateVectorBase64 } = request.query;

      const resolvedDocName =
        docName?.trim() ||
        (workspaceId ? tabberWorkspaceDocName(workspaceId) : TABBER_YJS_ROOT_DOC_NAME);

      const latestUpdate = await getLatestYjsUpdate(resolvedDocName);
      const selection = await profileServerDiagnosticStep(
        {
          operation: "bootstrap.diff",
          profileKey: "bootstrap.diff.selection",
          ids: {
            docName: resolvedDocName,
          },
          onSuccess: (result) => ({
            cause: result.mode,
            bytes: {
              full: result.fullBytes,
              returned: result.returnedBytes,
            },
            counts: {
              requestedDiff: result.requestedDiff ? 1 : 0,
              invalidStateVector: result.invalidStateVector ? 1 : 0,
            },
            noOp: result.mode === "empty",
          }),
        },
        () => selectBootstrapUpdate(latestUpdate, stateVectorBase64)
      );

      recordServerDiagnostic({
        operation: "bootstrap.respond",
        status: "success",
        durationMs: elapsedHighResMs(startedAt),
        cause: selection.mode,
        ids: {
          docName: resolvedDocName,
        },
        bytes: {
          full: selection.fullBytes,
          returned: selection.returnedBytes,
        },
        counts: {
          requestedDiff: selection.requestedDiff ? 1 : 0,
          invalidStateVector: selection.invalidStateVector ? 1 : 0,
        },
        noOp: selection.mode === "empty",
      });

      return {
        docName: resolvedDocName,
        updateBase64: selection.update ? Buffer.from(selection.update).toString("base64") : null,
        serverTime: Date.now(),
      };
    }
  );
}
