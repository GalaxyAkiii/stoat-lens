// just enough of Railway's API for the app test: the projects query
// and a log subscription over graphql-transport-ws
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

export const TOKEN = "test-token";

const project = {
  id: "p1",
  name: "stoat-selfhost",
  environments: { edges: [{ node: { id: "env-prod", name: "production" } }] },
  services: { edges: [{ node: { id: "svc-api", name: "api" } }, { node: { id: "svc-events", name: "events" } }] },
};

export async function startFakeRailway() {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      const query = JSON.parse(body).query;
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        return res.end(JSON.stringify({ errors: [{ message: "Not Authorized" }] }));
      }
      // like a workspace token, which is what Railway hands out by default:
      // `me` is refused but the top level projects list works
      if (query.includes("me {")) {
        return res.end(JSON.stringify({ errors: [{ message: "Not Authorized", path: ["me"] }], data: null }));
      }
      res.end(JSON.stringify({ data: { projects: { edges: [{ node: project }] } } }));
    });
  });

  const wss = new WebSocketServer({ server, handleProtocols: () => "graphql-transport-ws" });
  wss.on("connection", (ws, req) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return ws.close();
    let timer;
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === "connection_init") ws.send(JSON.stringify({ type: "connection_ack" }));
      if (msg.type !== "subscribe") return;
      const log = (serviceId, message, severity = "info") => ({
        timestamp: new Date().toISOString(),
        message,
        severity,
        tags: { serviceId, deploymentId: "d1" },
      });
      const send = (logs) => ws.send(JSON.stringify({ id: msg.id, type: "next", payload: { data: { environmentLogs: logs } } }));
      send([log("svc-api", "\u001b[32m INFO\u001b[0m revolt_delta: listening on 0.0.0.0:14702")]);
      let n = 0;
      timer = setInterval(() => {
        n++;
        if (n === 2) send([log("svc-api", " ERROR revolt_database: session not found, returning InvalidSession")]);
        else if (n === 3) send([log("svc-db", "this service wasn't picked, so it shouldn't show")]);
        else send([log(n % 2 ? "svc-events" : "svc-api", ` INFO heartbeat ${n}`)]);
      }, 700);
    });
    ws.on("close", () => clearInterval(timer));
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}/graphql/v2`, close: () => server.close() };
}
