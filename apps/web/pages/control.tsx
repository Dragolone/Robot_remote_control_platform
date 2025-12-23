import React, { useEffect, useRef, useState } from "react";

type Telemetry = {
  battery: number;
  x: number;
  y: number;
  timestamp?: number;
};

const WS_URL = "ws://localhost:4000/ws";
const DEFAULT_ROBOT_ID = "r1";
const RECONNECT_DELAY_MS = 2000;
const HISTORY_WINDOW_MS = 60_000;
const TELEMETRY_FEED_THROTTLE_MS = 2000; // debug feed only
const NO_TELEMETRY_THRESHOLD_MS = 5000;
const MAX_FEED_ITEMS = 200;
const MAX_DEBUG_TELEMETRY_FEED = 50;
const SPEED_MIN = 0.2;
const SPEED_MAX = 3;
const MINIMAP_SIZE = 220;
const MINIMAP_MIN_SCALE = 10;
const MINIMAP_MAX_SCALE = 120;
const MINIMAP_FOLLOW_LERP = 0.12;
const MINIMAP_SCALE_LERP = 0.08;

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t;
}

function pinnedAlert(
  list: Array<{
    ts: number;
    type: "control" | "telemetry" | "connection" | "alert";
    robotId: string;
    text: string;
  }>
) {
  return list.find((f) => f.type === "alert");
}
const batteryColor = (v: number) => {
  if (v < 20) return "#dc2626";
  if (v < 50) return "#d97706";
  return "#15803d";
};

const formatBattery = (v: number) => `${v.toFixed(1)}%`;

export default function ControlPage() {
  const [connected, setConnected] = useState(false);
  const [selectedRobotId, setSelectedRobotId] = useState(DEFAULT_ROBOT_ID);
  const [telemetryByRobot, setTelemetryByRobot] = useState<
    Record<string, Telemetry & { receivedAt?: number }>
  >({});
  const [telemetryHistory, setTelemetryHistory] = useState<
    Record<string, Array<{ timestamp: number; battery: number; x: number; y: number }>>
  >({});
  const [feed, setFeed] = useState<
    Array<{
      ts: number;
      type: "control" | "telemetry" | "connection" | "alert";
      robotId: string;
      text: string;
    }>
  >([]);
  const lastTelemetryFeedAtRef = useRef<Record<string, number>>({});
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<NodeJS.Timeout | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<
    "connected" | "reconnecting" | "disconnected"
  >("disconnected");
  const [feedFilter, setFeedFilter] = useState<
    "all" | "control" | "connection" | "alert" | "telemetry"
  >("all");
  const [feedPaused, setFeedPaused] = useState(false);
  const [debugOpen, setDebugOpen] = useState(false);
  const [debugTelemetryFeed, setDebugTelemetryFeed] = useState(false);
  const prevConnectionRef = useRef<"connected" | "reconnecting" | "disconnected">(
    "disconnected"
  );
  const lastAlertRef = useRef<{ lowBattery: boolean; noTelemetry: boolean }>({
    lowBattery: false,
    noTelemetry: false
  });
  const [speedMultiplier, setSpeedMultiplier] = useState(1);
  const [deadmanEnabled, setDeadmanEnabled] = useState(false);
  const [deadmanHeld, setDeadmanHeld] = useState(false);
  const lastControlVecRef = useRef<{ vx: number; vy: number }>({ vx: 0, vy: 0 });
  const minimapPointsRef = useRef<Array<{ t: number; x: number; y: number }>>([]);
  const radarPointsRef = useRef<Array<{ t: number; x: number; y: number }>>([]);
  const [minimapState, setMinimapState] = useState<{
    points: Array<{ t: number; x: number; y: number }>;
    cx: number;
    cy: number;
    scale: number;
  }>({ points: [], cx: 0, cy: 0, scale: 30 });
  const [radarRange, setRadarRange] = useState<5 | 10 | 20>(10);
  const [lastTelemetryTs, setLastTelemetryTs] = useState<number | null>(null);
  const [radarTick, setRadarTick] = useState(0);
  const robots = [
    { id: "r1", name: "Robot r1" }
    // future robots can be added here
  ];

  const pushFeed = (
    item: {
      ts: number;
      type: "control" | "telemetry" | "connection" | "alert";
      robotId: string;
      text: string;
    },
    { allowWhenPaused = false }: { allowWhenPaused?: boolean } = {}
  ) => {
    if (feedPaused && !allowWhenPaused) return;
    setFeed((prev) => [item, ...prev].slice(0, MAX_FEED_ITEMS));
  };

  const sendControl = (
    vx: number,
    vy: number,
    options?: { bypassDeadman?: boolean; label?: string }
  ) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const robotId = selectedRobotId;
    const ts = Date.now();
    const scaledVx = Number((vx * speedMultiplier).toFixed(3));
    const scaledVy = Number((vy * speedMultiplier).toFixed(3));
    if (
      deadmanEnabled &&
      !deadmanHeld &&
      !options?.bypassDeadman &&
      (scaledVx !== 0 || scaledVy !== 0)
    ) {
      return;
    }
    ws.send(
      JSON.stringify({
        type: "control",
        robotId,
        timestamp: ts,
        payload: { vx: scaledVx, vy: scaledVy }
      })
    );
    lastControlVecRef.current = { vx: scaledVx, vy: scaledVy };
    pushFeed({
      ts,
      type: "control",
      robotId,
      text: `control vx=${scaledVx}, vy=${scaledVy}`
    });
  };

  const scheduleReconnect = () => {
    if (reconnectTimerRef.current) return;
    setConnectionStatus("reconnecting");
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
      setConnectionStatus("connected");
      pushFeed({ ts: Date.now(), type: "connection", robotId: "-", text: "connected" });
    });

    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === "telemetry" && msg.robotId) {
          const receivedAt = Date.now();
          setLastTelemetryTs(receivedAt);
          const telemetryUpdate = {
            battery: msg.payload?.battery ?? 0,
            x: msg.payload?.x ?? 0,
            y: msg.payload?.y ?? 0,
            timestamp: msg.timestamp,
            receivedAt
          };
          setTelemetryByRobot((prev) => ({
            ...prev,
            [msg.robotId]: telemetryUpdate
          }));
          setTelemetryHistory((prev) => {
            const existing = prev[msg.robotId] || [];
            const next = [
              ...existing,
              {
                timestamp: telemetryUpdate.timestamp || receivedAt,
                battery: telemetryUpdate.battery,
                x: telemetryUpdate.x,
                y: telemetryUpdate.y
              }
            ].filter((p) => (telemetryUpdate.timestamp || receivedAt) - p.timestamp <= HISTORY_WINDOW_MS);
            return { ...prev, [msg.robotId]: next };
          });
          addMinimapPoint(telemetryUpdate.timestamp || receivedAt, telemetryUpdate.x, telemetryUpdate.y);
          addRadarPoint(telemetryUpdate.timestamp || receivedAt, telemetryUpdate.x, telemetryUpdate.y);
          const lastFeedTs = lastTelemetryFeedAtRef.current[msg.robotId] || 0;
          if (
            debugTelemetryFeed &&
            receivedAt - lastFeedTs >= TELEMETRY_FEED_THROTTLE_MS
          ) {
            lastTelemetryFeedAtRef.current[msg.robotId] = receivedAt;
            setFeed((prev) => {
              if (feedPaused) return prev;
              const entry = {
                ts: receivedAt,
                type: "telemetry" as const,
                robotId: msg.robotId,
                text: `telemetry battery=${telemetryUpdate.battery}, x=${telemetryUpdate.x}, y=${telemetryUpdate.y}`
              };
              const next = [entry, ...prev];
              const prunedTelemetry: typeof next = [];
              let telemetryCount = 0;
              for (const item of next) {
                if (item.type === "telemetry") {
                  telemetryCount += 1;
                  if (telemetryCount > MAX_DEBUG_TELEMETRY_FEED) continue;
                }
                prunedTelemetry.push(item);
                if (prunedTelemetry.length >= MAX_FEED_ITEMS) break;
              }
              return prunedTelemetry;
            });
          }
        }
      } catch (err) {
        console.error("failed to parse message", err);
      }
    });

    ws.addEventListener("close", () => {
      setConnected(false);
      setConnectionStatus("reconnecting");
      scheduleReconnect();
      pushFeed({
        ts: Date.now(),
        type: "connection",
        robotId: "-",
        text: "disconnected"
      });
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
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const prev = prevConnectionRef.current;
    if (connectionStatus !== prev) {
      if (connectionStatus === "reconnecting") {
        pushFeed({
          ts: Date.now(),
          type: "connection",
          robotId: "-",
          text: "reconnecting"
        });
      }
      prevConnectionRef.current = connectionStatus;
    }
  }, [connectionStatus]);

  useEffect(() => {
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deadmanEnabled, deadmanHeld, selectedRobotId, speedMultiplier]);

  const selectedTelemetry = telemetryByRobot[selectedRobotId] || {
    battery: 0,
    x: 0,
    y: 0
  };
  const lastUpdated = lastTelemetryTs;
  const latencyMs =
    selectedTelemetry.timestamp && selectedTelemetry.receivedAt
      ? Math.max(0, selectedTelemetry.receivedAt - selectedTelemetry.timestamp)
      : null;
  const noTelemetry =
    !lastTelemetryTs || Date.now() - lastTelemetryTs > NO_TELEMETRY_THRESHOLD_MS;

  const history = telemetryHistory[selectedRobotId] || [];
  const rate =
    history.length > 1
      ? `${(
          history.length /
          Math.max(1, (history[history.length - 1].timestamp - history[0].timestamp) / 1000)
        ).toFixed(2)} msg/s`
      : "—";
  const pinned = pinnedAlert(feed);
  const orientation =
    minimapState.points.length > 1
      ? {
          vx:
            minimapState.points[minimapState.points.length - 1].x -
            minimapState.points[minimapState.points.length - 2].x,
          vy:
            minimapState.points[minimapState.points.length - 1].y -
            minimapState.points[minimapState.points.length - 2].y
        }
      : lastControlVecRef.current;

  useEffect(() => {
    const ts = Date.now();
    const alerts = {
      lowBattery: selectedTelemetry.battery < 20,
      noTelemetry
    };
    if (alerts.lowBattery && !lastAlertRef.current.lowBattery) {
      pushFeed({
        ts,
        type: "alert",
        robotId: selectedRobotId,
        text: "Battery below 20%"
      });
    }
    if (alerts.noTelemetry && !lastAlertRef.current.noTelemetry) {
      pushFeed({
        ts,
        type: "alert",
        robotId: selectedRobotId,
        text: "No telemetry in last 5s"
      });
    }
    lastAlertRef.current = alerts;
  }, [noTelemetry, selectedTelemetry.battery, selectedRobotId]);

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.code === "Space") {
      if (deadmanEnabled) {
        setDeadmanHeld(true);
        e.preventDefault();
      }
    }
  };

  const handleKeyUp = (e: KeyboardEvent) => {
    if (e.code === "Space") {
      if (deadmanEnabled) {
        setDeadmanHeld(false);
        sendControl(0, 0, { bypassDeadman: true, label: "deadman-release" });
        e.preventDefault();
      }
    }
  };

  const nudge = (vx: number, vy: number) => {
    sendControl(vx, vy, { bypassDeadman: true, label: "nudge" });
    setTimeout(() => sendControl(0, 0, { bypassDeadman: true, label: "nudge-stop" }), 200);
  };

  const returnToOrigin = () => {
    const cur = telemetryByRobot[selectedRobotId] || { x: 0, y: 0 };
    const step = (axis: "x" | "y", value: number, cb?: () => void) => {
      if (Math.abs(value) < 0.05) {
        cb?.();
        return;
      }
      const dir = value > 0 ? -1 : 1;
      const duration = Math.min(1200, Math.max(300, Math.abs(value) * 400));
      const vx = axis === "x" ? dir : 0;
      const vy = axis === "y" ? dir : 0;
      sendControl(vx, vy, { bypassDeadman: true, label: "return-origin" });
      setTimeout(() => {
        sendControl(0, 0, { bypassDeadman: true, label: "return-origin-stop" });
        cb?.();
      }, duration);
    };
    step("x", cur.x, () => step("y", cur.y));
  };

  const resetControls = () => {
    setSpeedMultiplier(1);
    setDeadmanEnabled(false);
    setDeadmanHeld(false);
  };

  const addMinimapPoint = (t: number, x: number, y: number) => {
    const arr = minimapPointsRef.current;
    const last = arr[arr.length - 1];
    const dist = last ? Math.hypot(x - last.x, y - last.y) : Infinity;
    if (last) {
      const dt = t - last.t;
      if (dist < 0.05) return;
      if (dist < 0.2 && dt < 200) return;
    }
    arr.push({ t, x, y });
    const cutoff = t - HISTORY_WINDOW_MS;
    while (arr.length && arr[0].t < cutoff) arr.shift();
    if (arr.length > 300) arr.splice(0, arr.length - 300);

    const bbox = arr.reduce(
      (acc, p) => ({
        minX: Math.min(acc.minX, p.x),
        maxX: Math.max(acc.maxX, p.x),
        minY: Math.min(acc.minY, p.y),
        maxY: Math.max(acc.maxY, p.y)
      }),
      { minX: x, maxX: x, minY: y, maxY: y }
    );
    const w = Math.max(1, (bbox.maxX - bbox.minX) * 1.1);
    const h = Math.max(1, (bbox.maxY - bbox.minY) * 1.1);
    const targetScale =
      0.85 *
      Math.min(MINIMAP_SIZE / w, MINIMAP_SIZE / h);
    setMinimapState((prev) => {
      const cx = lerp(prev.cx, x, MINIMAP_FOLLOW_LERP);
      const cy = lerp(prev.cy, y, MINIMAP_FOLLOW_LERP);
      const scale = clamp(
        lerp(prev.scale || targetScale, targetScale, MINIMAP_SCALE_LERP),
        MINIMAP_MIN_SCALE,
        MINIMAP_MAX_SCALE
      );
      return { points: [...arr], cx, cy, scale };
    });
  };

  const addRadarPoint = (t: number, x: number, y: number) => {
    if (lastTelemetryTs && Date.now() - lastTelemetryTs > NO_TELEMETRY_THRESHOLD_MS) {
      return; // stale: freeze
    }
    const arr = radarPointsRef.current;
    const last = arr[arr.length - 1];
    const dist = last ? Math.hypot(x - last.x, y - last.y) : Infinity;
    if (last) {
      const dt = t - last.t;
      if (dist < 0.05) return;
      if (dist < 0.2 && dt < 200) return;
    }
    arr.push({ t, x, y });
    const cutoff = t - 15_000;
    while (arr.length && arr[0].t < cutoff) arr.shift();
    if (arr.length > 400) arr.splice(0, arr.length - 400);
    setRadarTick((n) => n + 1);
  };

  return (
    <div
      style={{
        fontFamily: "Inter, system-ui, -apple-system, sans-serif",
        color: "#1f2933",
        lineHeight: 1.5,
        minHeight: "100vh",
        background: "#f5f7fb",
        display: "grid",
        gridTemplateRows: "64px 1fr"
      }}
    >
      <nav
        style={{
          background: "#111827",
          color: "white",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "0 1.5rem",
          boxShadow: "0 2px 6px rgba(0,0,0,0.25)"
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
          <div
            style={{
              width: 36,
              height: 36,
              borderRadius: "50%",
              background: "linear-gradient(135deg, #06b6d4, #2563eb)",
              display: "grid",
              placeItems: "center",
              fontWeight: 800,
              fontSize: 14
            }}
          >
            RC
          </div>
          <div>
            <div style={{ fontWeight: 700, fontSize: 16 }}>Robot Control</div>
            <div style={{ fontSize: 12, color: "#cbd5e1" }}>Live command & telemetry</div>
          </div>
        </div>
        <div
          style={{
            padding: "0.35rem 0.65rem",
            borderRadius: 8,
            background:
              connectionStatus === "connected"
                ? "#0f766e"
                : connectionStatus === "reconnecting"
                ? "#b7791f"
                : "#c81e1e",
            border: "1px solid rgba(255,255,255,0.25)",
            minWidth: 140,
            textAlign: "center",
            fontWeight: 700
          }}
        >
          {connectionStatus.toUpperCase()}
        </div>
      </nav>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(0, 1.5fr) minmax(300px, 0.9fr)",
          gap: "0.85rem",
          padding: "0.85rem",
          maxWidth: 1280,
          width: "100%",
          margin: "0 auto",
          boxSizing: "border-box"
        }}
      >
        <main style={{ display: "grid", gap: "1rem", alignSelf: "start" }}>
          <section
            style={{
              background: "white",
              borderRadius: 12,
              border: "1px solid #e5e7eb",
              boxShadow: "0 4px 10px rgba(15,23,42,0.06)",
              padding: "1rem",
              display: "grid",
              gridTemplateColumns: "220px repeat(auto-fit, minmax(160px, 1fr))",
              gap: "0.75rem",
              alignItems: "center"
            }}
          >
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr",
                gap: "0.35rem",
                borderRight: "1px solid #e5e7eb",
                paddingRight: "0.75rem"
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "0.65rem" }}>
                <div
                  style={{
                    fontSize: 32,
                    fontWeight: 800,
                    fontVariantNumeric: "tabular-nums",
                    color: batteryColor(selectedTelemetry.battery),
                    minWidth: 96,
                    textAlign: "left"
                  }}
                >
                  {formatBattery(selectedTelemetry.battery)}
                </div>
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 12, color: "#52606d" }}>Battery</div>
                  <Sparkline history={history} width={150} height={54} />
                </div>
              </div>
            </div>
            <Stat label="Robot ID" value={selectedRobotId} />
            <Stat label="Position X" value={`${selectedTelemetry.x}`} />
            <Stat label="Position Y" value={`${selectedTelemetry.y}`} />
            <Stat label="Latency" value={latencyMs != null ? `${latencyMs} ms` : "—"} />
            <Stat
              label="Last update"
              value={
                lastUpdated ? new Date(lastUpdated).toLocaleTimeString() : "waiting..."
              }
            />
            <Stat label="Estimated rate" value={rate} />
          </section>

          {(selectedTelemetry.battery < 20 || noTelemetry) && (
            <section
              style={{
                background: "#fff7ed",
                border: "1px solid #f97316",
                color: "#9a3412",
                borderRadius: 12,
                padding: "0.75rem 1rem",
                boxShadow: "0 4px 10px rgba(15,23,42,0.06)"
              }}
            >
              <strong>Alert: </strong>
              {noTelemetry
                ? "No telemetry in the last 5 seconds."
                : "Battery below 20%."}
            </section>
          )}

          <section
            style={{
              background: "white",
              borderRadius: 12,
              border: "1px solid #e5e7eb",
              boxShadow: "0 4px 10px rgba(15,23,42,0.06)",
              padding: "1.25rem",
              display: "grid",
              gap: "1rem"
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <h3 style={{ margin: 0 }}>Control</h3>
              <span style={{ color: "#52606d", fontSize: 13 }}>
                Speed x{speedMultiplier.toFixed(1)} {deadmanEnabled ? "· Deadman ON (hold Space)" : ""}
              </span>
            </div>
            <label style={{ display: "grid", gap: "0.25rem" }}>
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span style={{ fontSize: 13, color: "#52606d" }}>Speed multiplier</span>
                <span style={{ fontSize: 13, color: "#111827" }}>
                  x{speedMultiplier.toFixed(1)}
                </span>
              </div>
              <input
                type="range"
                min={SPEED_MIN}
                max={SPEED_MAX}
                step={0.1}
                value={speedMultiplier}
                onChange={(e) => setSpeedMultiplier(Number(e.target.value))}
              />
            </label>
            <div style={{ fontSize: 13, color: "#52606d" }}>
              {deadmanEnabled
                ? "Deadman enabled: hold Space to move; release to auto-stop."
                : "Deadman disabled: buttons send immediately."}
            </div>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(3, 1fr)",
                gap: "0.65rem",
                alignItems: "center",
                justifyItems: "center",
                maxWidth: 460
              }}
            >
              <span />
              <button style={btnStyle} onClick={() => sendControl(0, 1)}>
                ↑ Up
              </button>
              <span />
              <button style={btnStyle} onClick={() => sendControl(-1, 0)}>
                ← Left
              </button>
              <button style={btnPrimaryStyle} onClick={() => sendControl(0, 0)}>
                ■ Stop
              </button>
              <button style={btnStyle} onClick={() => sendControl(1, 0)}>
                Right →
              </button>
              <span />
              <button style={btnStyle} onClick={() => sendControl(0, -1)}>
                Down ↓
              </button>
              <span />
            </div>
          </section>

          <section
            style={{
              background: "white",
              borderRadius: 12,
              border: "1px solid #e5e7eb",
              boxShadow: "0 4px 10px rgba(15,23,42,0.06)",
              padding: "1.25rem",
              display: "grid",
              gap: "0.75rem"
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center"
              }}
            >
              <h3 style={{ margin: 0 }}>Event / Action Feed</h3>
              <div style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
                <button
                  style={chipButton(feedPaused)}
                  onClick={() => setFeedPaused((p) => !p)}
                >
                  {feedPaused ? "Resume" : "Pause"}
                </button>
                <button style={chipButton(false)} onClick={() => setFeed([])}>
                  Clear
                </button>
              </div>
            </div>
            <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
              {(["all", "control", "connection", "alert", "telemetry"] as const).map(
                (f) => (
                  <button
                    key={f}
                    style={chipButton(feedFilter === f)}
                    onClick={() => setFeedFilter(f)}
                  >
                    {f.toUpperCase()}
                  </button>
                )
              )}
            </div>
            {pinned && (
              <div
                style={{
                  padding: "0.6rem 0.75rem",
                  borderRadius: 10,
                  border: "1px solid #f97316",
                  background: "#fff7ed",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "0.5rem"
                }}
              >
                <div style={{ display: "flex", flexDirection: "column" }}>
                  <strong style={{ color: "#9a3412", fontSize: 13 }}>
                    ALERT · {pinned.robotId}
                  </strong>
                  <span style={{ fontSize: 13, color: "#9a3412" }}>
                    {pinned.text}
                  </span>
                </div>
                <span style={{ fontSize: 12, color: "#b45309" }}>
                  {pinned.ts ? new Date(pinned.ts).toLocaleTimeString() : ""}
                </span>
              </div>
            )}
            <div style={{ display: "grid", gap: "0.4rem" }}>
              {feed.length === 0 && (
                <div style={{ color: "#9aa5b1", fontSize: 13 }}>Waiting for events...</div>
              )}
              {feed
                .filter((f) => feedFilter === "all" || f.type === feedFilter)
                .map((f) => (
                  <div
                    key={f.ts + f.text}
                    style={{
                      padding: "0.5rem 0.75rem",
                      borderRadius: 10,
                      border: "1px solid #e5e7eb",
                      background:
                        f.type === "control"
                          ? "#eef2ff"
                          : f.type === "connection"
                          ? "#ecfeff"
                          : f.type === "alert"
                          ? "#fff7ed"
                          : "#f8fafc",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: "0.75rem"
                    }}
                  >
                    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                      <strong style={{ fontSize: 13, color: "#111827" }}>
                        {f.type.toUpperCase()} · {f.robotId}
                      </strong>
                      <span style={{ fontSize: 13, color: "#52606d" }}>{f.text}</span>
                    </div>
                    <span style={{ fontSize: 12, color: "#9aa5b1" }}>
                      {new Date(f.ts).toLocaleTimeString()}
                    </span>
                  </div>
                ))}
            </div>
          </section>
        </main>

        <aside
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "1rem",
            alignSelf: "start"
          }}
        >
          <section
            style={{
              background: "white",
              borderRadius: 12,
              border: "1px solid #e5e7eb",
              boxShadow: "0 4px 10px rgba(15,23,42,0.06)",
              padding: "1rem",
              display: "grid",
              gap: "0.75rem"
            }}
          >
            <h3 style={{ margin: 0 }}>Video</h3>
            <div
              style={{
                border: "1px dashed #cbd5e1",
                borderRadius: 12,
                height: 180,
                display: "grid",
                placeItems: "center",
                color: "#52606d",
                background: "#f8fafc"
              }}
            >
              Video: not connected
            </div>
            <label style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
              <input type="checkbox" />
              Enable video when available
            </label>
          </section>

          <section
            style={{
              background: "white",
              borderRadius: 12,
              border: "1px solid #e5e7eb",
              boxShadow: "0 4px 10px rgba(15,23,42,0.06)",
              padding: "0.85rem",
              display: "grid",
              gap: "0.5rem"
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div>
                <h3 style={{ margin: 0 }}>Position Radar</h3>
                <span style={{ color: "#52606d", fontSize: 12 }}>fixed range, relative trail</span>
              </div>
              <div style={{ display: "flex", gap: "0.35rem", alignItems: "center" }}>
                {[5, 10, 20].map((r) => (
                  <button
                    key={r}
                    style={{
                      padding: "0.3rem 0.65rem",
                      borderRadius: 8,
                      border: radarRange === r ? "1px solid #2563eb" : "1px solid #e5e7eb",
                      background: radarRange === r ? "#e0f2fe" : "#f8fafc",
                      cursor: "pointer",
                      fontSize: 12
                    }}
                    onClick={() => setRadarRange(r as 5 | 10 | 20)}
                  >
                    ±{r}
                  </button>
                ))}
              </div>
            </div>
            <div
              style={{
                height: 220,
                display: "grid",
                overflow: "hidden",
                flexShrink: 0
              }}
            >
              <MiniMap
                minimap={minimapState}
                radarPoints={radarPointsRef.current}
                orientation={orientation}
                range={radarRange}
                radarTick={radarTick}
                stale={noTelemetry}
              />
            </div>
          </section>

          <section
            style={{
              background: "white",
              borderRadius: 12,
              border: "1px solid #e5e7eb",
              boxShadow: "0 4px 10px rgba(15,23,42,0.06)",
              padding: "1rem",
              display: "grid",
              gap: "0.5rem"
            }}
          >
            <h3 style={{ margin: 0 }}>Quick Actions</h3>
            <button style={btnPrimaryStyle} onClick={() => sendControl(0, 0, { bypassDeadman: true })}>
              Stop
            </button>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(3, 1fr)",
                gap: "0.35rem",
                justifyItems: "center",
                alignItems: "center"
              }}
            >
              <div />
              <button style={btnStyle} onClick={() => nudge(0, 1)}>
                Nudge ↑
              </button>
              <div />
              <button style={btnStyle} onClick={() => nudge(-1, 0)}>
                Nudge ←
              </button>
              <div />
              <button style={btnStyle} onClick={() => nudge(1, 0)}>
                Nudge →
              </button>
              <div />
              <button style={btnStyle} onClick={() => nudge(0, -1)}>
                Nudge ↓
              </button>
              <div />
            </div>
            <button style={btnStyle} onClick={returnToOrigin}>
              Return to origin
            </button>
            <button style={btnStyle} onClick={resetControls}>
              Reset controls
            </button>
          </section>

          <section
            style={{
              background: "white",
              borderRadius: 12,
              border: "1px solid #e5e7eb",
              boxShadow: "0 4px 10px rgba(15,23,42,0.06)",
              padding: "1rem",
              display: "grid",
              gap: "0.5rem"
            }}
          >
            <h3 style={{ margin: 0 }}>Settings</h3>
            <div style={{ display: "grid", gap: "0.35rem" }}>
              {robots.map((r) => {
                const active = r.id === selectedRobotId;
                return (
                  <button
                    key={r.id}
                    style={{
                      ...listBtnStyle,
                      background: active ? "#e0f2fe" : "#f8fafc",
                      borderColor: active ? "#38bdf8" : "#e5e7eb",
                      color: active ? "#075985" : "#111827"
                    }}
                    onClick={() => setSelectedRobotId(r.id)}
                  >
                    <div style={{ fontWeight: 700 }}>{r.name}</div>
                    <div style={{ fontSize: 12, color: "#52606d" }}>id: {r.id}</div>
                  </button>
                );
              })}
            </div>
            <label style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
              <input
                type="checkbox"
                checked={deadmanEnabled}
                onChange={(e) => setDeadmanEnabled(e.target.checked)}
              />
              Deadman switch (Space to move, auto-stop on release)
            </label>
            <div style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
              <input
                type="checkbox"
                checked={debugTelemetryFeed}
                onChange={(e) => setDebugTelemetryFeed(e.target.checked)}
              />
              <span>Show telemetry in feed (debug)</span>
            </div>
          </section>

          <section
            style={{
              background: "white",
              borderRadius: 12,
              border: "1px solid #e5e7eb",
              boxShadow: "0 4px 10px rgba(15,23,42,0.06)",
              padding: "1rem",
              display: "grid",
              gap: "0.35rem"
            }}
          >
            <h3 style={{ margin: 0 }}>Connection</h3>
            <div style={{ fontSize: 13, color: "#52606d" }}>WS: {WS_URL}</div>
            <div style={{ fontSize: 13, color: "#111827" }}>
              Status: {connectionStatus} {deadmanEnabled ? "· Deadman ON" : ""}
            </div>
            <div style={{ fontSize: 13, color: "#52606d" }}>
              Last update:{" "}
              {lastUpdated ? new Date(lastUpdated).toLocaleTimeString() : "waiting..."}
            </div>
            <div style={{ fontSize: 13, color: "#52606d" }}>
              Latency: {latencyMs != null ? `${latencyMs} ms` : "—"}
            </div>
            <div style={{ fontSize: 13, color: "#52606d" }}>Rate: {rate}</div>
          </section>
        </aside>
      </div>
    </div>
  );
}

type StatProps = { label: string; value: string };

function Stat({ label, value }: StatProps) {
  return (
    <div
      style={{
        padding: "0.75rem",
        borderRadius: 10,
        border: "1px solid #e5e7eb",
        background: "#f8fafc",
        minWidth: 110
      }}
    >
      <div style={{ fontSize: 12, color: "#52606d" }}>{label}</div>
      <div
        style={{
          fontSize: 18,
          fontWeight: 700,
          fontVariantNumeric: "tabular-nums",
          minWidth: 90
        }}
      >
        {value}
      </div>
    </div>
  );
}

const btnStyle: React.CSSProperties = {
  padding: "0.65rem 0.5rem",
  width: "100%",
  borderRadius: 10,
  border: "1px solid #d1d5db",
  background: "#f8fafc",
  cursor: "pointer",
  fontWeight: 700,
  color: "#111827",
  transition: "all 120ms ease",
  boxShadow: "0 2px 4px rgba(15,23,42,0.08)"
};

const btnPrimaryStyle: React.CSSProperties = {
  ...btnStyle,
  background: "linear-gradient(135deg, #06b6d4, #2563eb)",
  color: "white",
  border: "1px solid #0ea5e9"
};

const listBtnStyle: React.CSSProperties = {
  width: "100%",
  textAlign: "left",
  padding: "0.75rem",
  borderRadius: 10,
  border: "1px solid #e5e7eb",
  background: "#f8fafc",
  cursor: "pointer",
  boxShadow: "0 2px 4px rgba(15,23,42,0.05)",
  transition: "all 120ms ease"
};

function Sparkline({
  history,
  width = 240,
  height = 100
}: {
  history: Array<{ timestamp: number; battery: number }>;
  width?: number;
  height?: number;
}) {
  if (!history.length) {
    return <div style={{ color: "#9aa5b1", fontSize: 13 }}>No telemetry yet.</div>;
  }

  const padding = 24;
  const minBattery = Math.min(...history.map((h) => h.battery), 0);
  const maxBattery = Math.max(...history.map((h) => h.battery), 100);
  const now = Date.now();
  const windowStart = now - HISTORY_WINDOW_MS;
  const points = history
    .filter((h) => h.timestamp >= windowStart)
    .map((h) => {
      const x =
        padding +
        ((h.timestamp - windowStart) / HISTORY_WINDOW_MS) * (width - padding * 2);
      const y =
        height -
        padding -
        ((h.battery - minBattery) / Math.max(1, maxBattery - minBattery)) *
          (height - padding * 2);
      return `${x},${y}`;
    });

  return (
    <svg
      width="100%"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label="Battery over time"
      style={{ border: "1px solid #e5e7eb", borderRadius: 10, background: "#f8fafc" }}
    >
      <polyline
        fill="none"
        stroke="#2563eb"
        strokeWidth={2}
        points={points.join(" ")}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      <line
        x1={padding}
        x2={width - padding}
        y1={height - padding}
        y2={height - padding}
        stroke="#cbd5e1"
        strokeDasharray="4 4"
      />
      <text x={padding} y={padding} fontSize={12} fill="#52606d">
        Battery %
      </text>
    </svg>
  );
}

function MiniMap({
  minimap,
  radarPoints,
  orientation,
  range,
  radarTick,
  stale
}: {
  minimap: { points: Array<{ t: number; x: number; y: number }>; cx: number; cy: number; scale: number };
  radarPoints: Array<{ t: number; x: number; y: number }>;
  orientation: { vx: number; vy: number };
  range: 5 | 10 | 20;
  radarTick: number;
  stale: boolean;
}): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ w: number; h: number }>({ w: MINIMAP_SIZE, h: MINIMAP_SIZE });

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(160, el.clientWidth || MINIMAP_SIZE);
      const h = Math.max(160, el.clientHeight || MINIMAP_SIZE);
      const canvas = canvasRef.current;
      if (canvas) {
        canvas.width = Math.floor(w * dpr);
        canvas.height = Math.floor(h * dpr);
        canvas.style.width = `${w}px`;
        canvas.style.height = `${h}px`;
        const ctx = canvas.getContext("2d");
        if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      setSize({ w, h });
    };
    resize();
    if (typeof ResizeObserver !== "undefined") {
      const obs = new ResizeObserver(resize);
      obs.observe(el);
      return () => obs.disconnect();
    }
    return;
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const { w, h } = size;
    const padding = 12;
    const r = Math.max(10, Math.min(w, h) / 2 - padding);
    const cx = w / 2;
    const cy = h / 2;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#f8fafc";
    ctx.fillRect(0, 0, w, h);

    const points = radarPoints.slice(-120);
    const latest = points[points.length - 1];
    if (!latest) {
      ctx.fillStyle = "#9aa5b1";
      ctx.font = "12px Inter, system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("No telemetry yet.", cx, cy);
      return;
    }

    const toScreen = (dx: number, dy: number) => ({
      x: cx + (dx / range) * r,
      y: cy - (dy / range) * r
    });

    // concentric circles full 360
    const circles = [1, 0.66, 0.33];
    circles.forEach((f, idx) => {
      ctx.beginPath();
      ctx.strokeStyle = idx === 0 ? "#e5e7eb" : "#edf2f7";
      ctx.lineWidth = 1;
      ctx.setLineDash(idx === 0 ? [] : [4, 4]);
      ctx.arc(cx, cy, r * f, 0, Math.PI * 2);
      ctx.stroke();
    });
    ctx.setLineDash([]);
    // cross
    ctx.strokeStyle = "#e5e7eb";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx, padding);
    ctx.lineTo(cx, h - padding);
    ctx.moveTo(padding, cy);
    ctx.lineTo(w - padding, cy);
    ctx.stroke();

    // labels
    ctx.fillStyle = "#9aa5b1";
    ctx.font = "10px Inter, system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(`+${range}`, cx + 4, padding + 12);
    ctx.fillText(`-${range}`, cx + 4, h - padding - 4);
    ctx.textAlign = "right";
    ctx.fillText(`+${range}`, w - padding, cy - 6);
    ctx.textAlign = "left";
    ctx.fillText(`-${range}`, padding, cy - 6);

    // trail
    const now = latest.t;
    ctx.lineWidth = 3;
    ctx.lineCap = "round";
    for (let i = 1; i < points.length; i += 1) {
      const age = (now - points[i].t) / 1000;
      const alpha = clamp(1 - age / 10, 0.2, 1);
      const p0 = toScreen(points[i - 1].x - latest.x, points[i - 1].y - latest.y);
      const p1 = toScreen(points[i].x - latest.x, points[i].y - latest.y);
      ctx.strokeStyle = `rgba(34,197,94,${alpha})`;
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.stroke();
    }

    // marker and heading
    const dir =
      orientation.vx === 0 && orientation.vy === 0 && points.length > 1
        ? {
            vx: points[points.length - 1].x - points[points.length - 2].x,
            vy: points[points.length - 1].y - points[points.length - 2].y
          }
        : orientation;
    const heading = Math.atan2(-(dir.vy || 0), dir.vx || 0.0001);
    const markerLen = Math.min(w, h) * 0.08;
    const px = cx;
    const py = cy;
    ctx.fillStyle = "#16a34a";
    ctx.beginPath();
    ctx.ellipse(px, py, 6, 6, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(heading);
    ctx.beginPath();
    ctx.moveTo(0, -markerLen * 0.4);
    ctx.lineTo(markerLen * 0.9, 0);
    ctx.lineTo(0, markerLen * 0.4);
    ctx.lineTo(markerLen * 0.25, 0);
    ctx.closePath();
    ctx.fill();
    ctx.restore();

    if (stale) {
      ctx.fillStyle = "rgba(255,255,255,0.65)";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#9aa5b1";
      ctx.font = "12px Inter, system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("Telemetry stale", cx, cy);
    }
  }, [minimap.points, radarPoints, radarTick, orientation, range, size, stale]);

  return (
    <div ref={containerRef} style={{ width: "100%", height: "100%", minHeight: 200 }}>
      <canvas ref={canvasRef} />
    </div>
  );
}

const chipButton = (active: boolean): React.CSSProperties => ({
  padding: "0.35rem 0.75rem",
  borderRadius: 999,
  border: active ? "1px solid #2563eb" : "1px solid #e5e7eb",
  background: active ? "#e0f2fe" : "#f8fafc",
  color: active ? "#1d4ed8" : "#111827",
  cursor: "pointer",
  fontWeight: 600,
  fontSize: 13
});

