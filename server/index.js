// server/index.js  (run: npm init -y && npm i ws && node index.js)
const { WebSocketServer } = require("ws");
const wss = new WebSocketServer({ port: process.env.PORT || 8080 });

// rooms: Map<code, Set<ws>>
const rooms = new Map();

wss.on("connection", (ws) => {
  let currentRoom = null;

  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());

    if (msg.type === "join" && typeof msg.code === "string") {
      currentRoom = msg.code.trim().toUpperCase();
      if (!rooms.has(currentRoom)) rooms.set(currentRoom, new Set());
      const peers = rooms.get(currentRoom);
      if (peers.size >= 2) {
        ws.send(JSON.stringify({ type: "error", message: "Room full" }));
        return;
      }
      peers.add(ws);
      ws.send(JSON.stringify({ type: "joined", peers: peers.size }));
      // Notify the other peer that both are present
      if (peers.size === 2) {
        for (const p of peers) {
          if (p !== ws) p.send(JSON.stringify({ type: "peer-ready" }));
        }
      }
      return;
    }

    if (currentRoom && rooms.has(currentRoom)) {
      for (const peer of rooms.get(currentRoom)) {
        if (peer !== ws && peer.readyState === 1) {
          peer.send(JSON.stringify(msg));
        }
      }
    }
  });

  ws.on("close", () => {
    if (currentRoom && rooms.has(currentRoom)) {
      rooms.get(currentRoom).delete(ws);
      if (rooms.get(currentRoom).size === 0) rooms.delete(currentRoom);
    }
  });
});