import http from "node:http";
import { WebSocketServer } from "ws";

const PORT = process.env.PORT || 10000;
const rooms = new Map(); // code -> Set<WebSocket>

function normalizeCode(raw) {
  return String(raw || "").trim().toUpperCase();
}

function joinRoom(ws, code) {
  if (!code) return null;
  if (ws.roomCode && ws.roomCode !== code) {
    leaveRoom(ws);
  }
  let room = rooms.get(code);
  if (!room) {
    room = new Set();
    rooms.set(code, room);
  }
  room.add(ws);
  ws.roomCode = code;
  return room;
}

function leaveRoom(ws) {
  const code = ws.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  if (room) {
    room.delete(ws);
    if (room.size === 0) {
      rooms.delete(code);
    } else {
      broadcast(room, ws, { type: "peer-left", code, peerCount: room.size });
    }
  }
  ws.roomCode = null;
}

function broadcast(room, senderWs, payload) {
  const raw = JSON.stringify(payload);
  for (const client of room) {
    if (client !== senderWs && client.readyState === 1) {
      client.send(raw);
    }
  }
}

function broadcastAll(room, payload) {
  const raw = JSON.stringify(payload);
  for (const client of room) {
    if (client.readyState === 1) {
      client.send(raw);
    }
  }
}

const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("ProjTouch signaling server running");
});

const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
  ws.on("message", (rawData) => {
    let msg;
    try {
      msg = JSON.parse(rawData.toString());
    } catch {
      ws.send(JSON.stringify({ type: "error", message: "Invalid JSON" }));
      return;
    }

    const code = normalizeCode(msg.code || ws.roomCode);

    if (msg.type === "join") {
      if (!code) {
        ws.send(JSON.stringify({ type: "error", message: "Missing room code" }));
        return;
      }
      ws.role = msg.role || "unknown";
      const room = joinRoom(ws, code);

      ws.send(
        JSON.stringify({
          type: "joined",
          code,
          role: ws.role,
          peerCount: room.size,
        })
      );

      if (room.size >= 2) {
        broadcastAll(room, {
          type: "peer-ready",
          code,
          peerCount: room.size,
        });
      }
      return;
    }

    if (!code || !rooms.has(code)) {
      ws.send(JSON.stringify({ type: "error", message: "Not in a room" }));
      return;
    }

    const room = rooms.get(code);

    if (
      msg.type === "sdp" ||
      msg.type === "ice" ||
      msg.type === "pointer" ||
      msg.type === "calibrate"
    ) {
      broadcast(room, ws, { ...msg, code });
    }
  });

  ws.on("close", () => leaveRoom(ws));
  ws.on("error", () => leaveRoom(ws));
});

server.listen(PORT, () => {
  console.log(`ProjTouch signaling listening on :${PORT}`);
});