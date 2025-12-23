const http = require("http");
const express = require("express");
const { WebSocketServer } = require("ws");
const app = express();
const port = process.env.PORT || 4000;

app.use(express.json());

const robots = [
  { id: "r1", name: "Mock Rover", status: "idle" },
  { id: "r2", name: "Mock Arm", status: "active" }
];

app.get("/", (_req, res) => {
  res.send("Server skeleton is running.");
});

app.post("/login", (_req, res) => {
  res.json({ token: "mock-token", userId: "u1" });
});

app.get("/robots", (_req, res) => {
  res.json(robots);
});

app.get("/robots/:id", (req, res) => {
  const robot = robots.find((r) => r.id === req.params.id);
  if (!robot) {
    return res.status(404).json({ error: "Robot not found" });
  }
  res.json(robot);
});

const server = http.createServer(app);

const wss = new WebSocketServer({ server, path: "/ws" });

const robotConnections = new Map(); // robotId -> ws
const operatorConnections = new Set(); // ws set
const telemetryLogTracker = new Map(); // robotId -> last log timestamp

wss.on("connection", (ws, req) => {
  ws.isAlive = true;
  ws.role = "operator"; // default role
  ws.robotId = null;
  operatorConnections.add(ws);
  ws.on("pong", function () {
    this.isAlive = true;
  });

  const clientAddress = req.socket.remoteAddress;
  console.log(`ws client connected: ${clientAddress}`);

  ws.on("message", (data) => {
    let parsed;
    try {
      parsed = JSON.parse(data.toString());
    } catch (err) {
      return ws.send(data); // non-JSON: just echo back
    }

    // role declaration from robot client
    if (parsed.type === "auth" && parsed.payload?.role === "robot") {
      ws.role = "robot";
      ws.robotId = parsed.payload.robotId || null;
      operatorConnections.delete(ws);
      if (ws.robotId) {
        robotConnections.set(ws.robotId, ws);
      }
      console.log(`ws client identified as robot: ${ws.robotId || "unknown"}`);
      return ws.send(JSON.stringify({ ok: true, role: ws.role, robotId: ws.robotId }));
    }

    // telemetry from robot -> broadcast to operators
    if (parsed.type === "telemetry" && ws.role === "robot") {
      const rid = parsed.robotId || ws.robotId;
      const now = Date.now();
      const lastLog = telemetryLogTracker.get(rid) || 0;
      if (now - lastLog >= 1000) {
        console.log(`telemetry received from robotId=${rid}`);
        telemetryLogTracker.set(rid, now);
      }
      operatorConnections.forEach((client) => {
        if (client.readyState === client.OPEN) {
          client.send(JSON.stringify({ ...parsed, robotId: rid }));
        }
      });
      return; // do not echo back to robot
    }

    // control messages: forward to robot if connected
    if (parsed.type === "control" && parsed.robotId) {
      const targetRobotId = parsed.robotId;
      const target = robotConnections.get(targetRobotId);
      if (target) {
        target.send(JSON.stringify(parsed));
      } else {
        console.log(`no robot connected for robotId=${targetRobotId}`);
      }
    }

    // echo back to sender (original behavior kept)
    ws.send(data);
  });

  ws.on("close", () => {
    console.log(`ws client disconnected: ${clientAddress}`);
    operatorConnections.delete(ws);
    if (ws.robotId && robotConnections.get(ws.robotId) === ws) {
      robotConnections.delete(ws.robotId);
    }
  });
});

const interval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      return ws.terminate();
    }
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

wss.on("close", () => {
  clearInterval(interval);
});

server.listen(port, () => {
  console.log(`server listening on http://localhost:${port}`);
});

