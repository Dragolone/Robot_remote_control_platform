# Robot Remote Control Platform (Skeleton)

Step 1: adds minimal mock HTTP API in `apps/server` (no database, WebSocket, or auth).

## Structure
- `apps/web` — Next.js + TypeScript (dev: `npm run dev`, port 3000)
- `apps/server` — Express server (dev: `npm run dev`, port 4000)
- `apps/robot-sim` — Node script (dev: `npm run dev`, no port; logs to console)
- `infra/docker-compose.yml` — placeholder for future containers

## Getting Started
From the repo root:

1. Install dependencies (workspace-aware):
   ```bash
   npm install
   ```

2. Run each service:
   - Web: `cd apps/web && npm run dev` (http://localhost:3000)
   - Server: `cd apps/server && npm run dev` (http://localhost:4000)
   - Robot sim: `cd apps/robot-sim && npm run dev` (prints “robot-sim running”)

## Mock API (apps/server)
- POST `/login` -> `{ token: "mock-token", userId: "u1" }`
- GET `/robots` -> array of robots `{ id, name, status }`
- GET `/robots/:id` -> robot detail, 404 if not found

Example curl tests (server must be running on port 4000):
```bash
curl -X POST http://localhost:4000/login
curl http://localhost:4000/robots
curl http://localhost:4000/robots/r1
```

## WebSocket (apps/server)
- Path: `ws://localhost:4000/ws`
- Message shape (echoed back as-is):
  ```json
  { "type": "...", "robotId": "...", "timestamp": 1730000000000, "payload": {} }
  ```
- Heartbeat: server pings every 30s; dead connections are terminated.

Test with wscat (server running on port 4000):
```bash
npx wscat -c ws://localhost:4000/ws
# then send once connected:
> {"type":"telemetry","robotId":"r1","timestamp":1730000000000,"payload":{"hello":"world"}}
```

TODO: upgrade Next.js to patched version before production
