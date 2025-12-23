import { useEffect, useRef, useState } from "react";

type Telemetry = {
  battery: number;
  x: number;
  y: number;
};

const WS_URL = "ws://localhost:4000/ws";
const ROBOT_ID = "r1";
const RECONNECT_DELAY_MS = 2000;

export default function ControlPage() {
  const [connected, setConnected] = useState(false);
  const [telemetry, setTelemetry] = useState<Telemetry>({
    battery: 0,
    x: 0,
    y: 0
  });
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<NodeJS.Timeout | null>(null);

  const sendControl = (vx: number, vy: number) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        type: "control",
        robotId: ROBOT_ID,
        timestamp: Date.now(),
        payload: { vx, vy }
      })
    );
  };

  const scheduleReconnect = () => {
    if (reconnectTimerRef.current) return;
    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null;
      connect();
    }, RECONNECT_DELAY_MS);
  };

  const connect = () => {
    const ws = new WebSocket(WS_URL);
    wsRef.current = ws;

    ws.addEventListener("open", () => {
      setConnected(true);
    });

    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === "telemetry" && msg.robotId === ROBOT_ID) {
          setTelemetry({
            battery: msg.payload?.battery ?? 0,
            x: msg.payload?.x ?? 0,
            y: msg.payload?.y ?? 0
          });
        }
      } catch (err) {
        console.error("failed to parse message", err);
      }
    });

    ws.addEventListener("close", () => {
      setConnected(false);
      scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      ws.close();
    });
  };

  useEffect(() => {
    connect();
    return () => {
      if (wsRef.current) wsRef.current.close();
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <main style={{ padding: "2rem", fontFamily: "sans-serif" }}>
      <h1>Robot Control</h1>
      <p>Status: {connected ? "connected" : "disconnected"}</p>
      <div style={{ marginTop: "1rem" }}>
        <div>Battery: {telemetry.battery}</div>
        <div>
          Position: x={telemetry.x} y={telemetry.y}
        </div>
      </div>

      <div style={{ marginTop: "1.5rem", display: "grid", gap: "0.5rem" }}>
        <button onClick={() => sendControl(0, 1)}>Up (vy=1)</button>
        <div style={{ display: "flex", gap: "0.5rem" }}>
          <button onClick={() => sendControl(-1, 0)}>Left (vx=-1)</button>
          <button onClick={() => sendControl(0, 0)}>Stop (vx=0, vy=0)</button>
          <button onClick={() => sendControl(1, 0)}>Right (vx=1)</button>
        </div>
        <button onClick={() => sendControl(0, -1)}>Down (vy=-1)</button>
      </div>
    </main>
  );
}

