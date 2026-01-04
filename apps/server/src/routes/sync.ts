import type { FastifyInstance } from "fastify";
import type { WebSocket } from "@fastify/websocket";
import { verifyToken } from "../auth";
import type { SyncEnvelope } from "@tabber/shared";

export async function syncRoutes(fastify: FastifyInstance) {
  fastify.get("/sync", { websocket: true }, (socket: WebSocket, request) => {
    // Get token from query string for WebSocket auth
    const url = new URL(request.url, `http://${request.headers.host}`);
    const token = url.searchParams.get("token");

    if (!verifyToken(token)) {
      socket.close(4001, "Unauthorized");
      return;
    }

    fastify.log.info("Client connected to sync");

    socket.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => {
      try {
        const message = JSON.parse(data.toString()) as SyncEnvelope;
        fastify.log.info({ type: message.type }, "Received sync message");

        // TODO: Handle sync messages
        // For now, just acknowledge
        socket.send(
          JSON.stringify({
            type: "sync_ack",
            messageId: message.messageId,
            timestamp: Date.now(),
            payload: { success: true },
          })
        );
      } catch (err) {
        fastify.log.error(err, "Failed to parse sync message");
        socket.send(
          JSON.stringify({
            type: "error",
            timestamp: Date.now(),
            payload: { code: "PARSE_ERROR", message: "Invalid message format" },
          })
        );
      }
    });

    socket.on("close", () => {
      fastify.log.info("Client disconnected from sync");
    });

    socket.on("error", (err: Error) => {
      fastify.log.error(err, "WebSocket error");
    });
  });
}

