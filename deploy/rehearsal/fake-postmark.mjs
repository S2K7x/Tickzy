// Accepts mail like Postmark and shows what was "sent": GET /sent. Rehearsals only; never part of a deployment.
import { createServer } from "node:http";
const sent = [];
createServer((req, res) => {
  const json = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (req.method === "GET" && req.url === "/sent") return json(200, sent);
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    if (req.method !== "POST" || req.url !== "/email") return json(404, { ErrorCode: 404, Message: "not here" });
    if (req.headers["x-postmark-server-token"] !== "rehearsal-server-token") return json(401, { ErrorCode: 10, Message: "bad token" });
    const mail = JSON.parse(raw);
    sent.push(mail);
    json(200, { ErrorCode: 0, Message: "OK", MessageID: `00000000-0000-4000-8000-${String(sent.length).padStart(12, "0")}`, SubmittedAt: new Date().toISOString(), To: mail.To });
  });
}).listen(8025, "0.0.0.0");
