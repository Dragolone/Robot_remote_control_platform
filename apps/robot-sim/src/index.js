const WebSocket = require("ws");

const WS_URL = "ws://localhost:4000/ws";
const ROBOT_ID = "r1";
const TELEMETRY_INTERVAL_MS = 100;
const RECONNECT_DELAY_MS = 2000;
const STATUS_LOG_INTERVAL_MS = 1000;

let state = {
  x: 0,
  y: 0,
  vx: 0,
  vy: 0,
  battery: 100
};

let telemetryTimer = null;
let statusLogTimer = null;
let reconnectTimer = null;

const startTelemetry = (ws) => {
  stopTelemetry();
  telemetryTimer = setInterval(() => {
    // simple physics update
    state.x += state.vx * (TELEMETRY_INTERVAL_MS / 1000);
    state.y += state.vy * (TELEMETRY_INTERVAL_MS / 1000);
    state.battery = Math.max(0, state.battery - 0.01);

    const message = {
      type: "telemetry",
      robotId: ROBOT_ID,
      timestamp: Date.now(),
      payload: {
        battery: Number(state.battery.toFixed(2)),
        x: Number(state.x.toFixed(3)),
        y: Number(state.y.toFixed(3))
      }
    };
    ws.send(JSON.stringify(message));
  }, TELEMETRY_INTERVAL_MS);
};

const stopTelemetry = () => {
  if (telemetryTimer) {
    clearInterval(telemetryTimer);
    telemetryTimer = null;
  }
};

const startStatusLog = () => {
  stopStatusLog();
  statusLogTimer = setInterval(() => {
    console.log(
      `state robot=${ROBOT_ID} x=${state.x.toFixed(3)} y=${state.y.toFixed(
        3
      )} battery=${state.battery.toFixed(2)}`
    );
  }, STATUS_LOG_INTERVAL_MS);
};

const stopStatusLog = () => {
  if (statusLogTimer) {
    clearInterval(statusLogTimer);
    statusLogTimer = null;
  }
};

const scheduleReconnect = () => {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, RECONNECT_DELAY_MS);
};

const handleControl = (payload) => {
  console.log("received control payload:", payload);
  const { vx, vy } = payload || {};
  if (typeof vx === "number") state.vx = vx;
  if (typeof vy === "number") state.vy = vy;
};

function connect() {
  console.log(`connecting to ${WS_URL} ...`);
  const ws = new WebSocket(WS_URL);

  ws.on("open", () => {
    console.log("ws connected");
    ws.send(
      JSON.stringify({
        type: "auth",
        payload: { role: "robot", robotId: ROBOT_ID }
      })
    );
    startTelemetry(ws);
    startStatusLog();
  });

  ws.on("message", (data) => {
    try {
      const msg = JSON.parse(data.toString());
      if (msg.type === "control" && msg.robotId === ROBOT_ID) {
        console.log("received control message:", msg.payload);
        handleControl(msg.payload);
      }
    } catch (err) {
      console.error("failed to parse message", err);
    }
  });

  ws.on("close", () => {
    console.log("ws disconnected");
    stopTelemetry();
    stopStatusLog();
    scheduleReconnect();
  });

  ws.on("error", (err) => {
    console.error("ws error", err.message);
  });
}

connect();

