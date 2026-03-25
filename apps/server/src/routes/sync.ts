import type { FastifyInstance } from "fastify";
import type { WebSocket } from "@fastify/websocket";
import { verifyToken } from "../auth";
import { setupWSConnection } from "../yjs";

export async function syncRoutes(fastify: FastifyInstance) {
  fastify.get<{ Params: { docName: string } }>(
    "/sync/:docName",
    { websocket: true },
    (socket: WebSocket, request) => {
    // Get token from query string for WebSocket auth
    const url = new URL(request.raw.url || "", `http://${request.headers.host}`);
    const token = url.searchParams.get("token");

    if (!verifyToken(token)) {
      socket.close(4001, "Unauthorized");
      return;
    }

    const docName = request.params.docName;
    fastify.log.info({ docName }, "Client connected to Yjs sync");

    void setupWSConnection(socket as any, docName, true).catch((err) => {
      fastify.log.error({ err, docName }, "Failed to initialize Yjs sync connection");
      try {
        socket.close(1011, "Sync initialization failed");
      } catch {
        // ignore
      }
    });

    socket.on("close", () => {
      fastify.log.info({ docName }, "Client disconnected from Yjs sync");
    });

    socket.on("error", (err: Error) => {
      fastify.log.error(err, "WebSocket error");
    });
  });
}
