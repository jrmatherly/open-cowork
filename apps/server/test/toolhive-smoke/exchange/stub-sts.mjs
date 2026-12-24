// Stands in for open-cowork's internal RFC 8693 endpoint (P4 Task 19) in the token-exchange spike.
// GET /requests lists every form it received, with the Basic user but never the secret.
import { createServer } from "node:http";

const SECRET = process.env.EXCHANGE_SECRET ?? "xchg-secret";
const log = [];

const ANSWERS = {
  "t-alice": { "urn:open-cowork:upstream:a": "upstream-a-alice" },
  "t-bob": {},
};
// A member run.ts made up: upstream a takes the desktop and refuses the member's automation.
const answer = (token, audience) =>
  ANSWERS[token]?.[audience] ??
  (audience === "urn:open-cowork:upstream:a" &&
  /^ocw_m_[a-z0-9]+-desktop-0+$/.test(token)
    ? "upstream-a-member"
    : undefined);

createServer((req, res) => {
  const send = (status, body) => {
    res.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(body));
  };
  if (req.method === "GET" && req.url === "/requests") return send(200, log);
  if (req.method !== "POST" || req.url !== "/oauth/token")
    return send(404, { error: "not_found" });
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    const form = Object.fromEntries(new URLSearchParams(raw));
    const basic = /^Basic (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const pair =
      basic === undefined ? "" : Buffer.from(basic, "base64").toString("utf8");
    const colon = pair.indexOf(":");
    const user = colon < 0 ? null : decodeURIComponent(pair.slice(0, colon));
    const secretOk =
      colon >= 0 && decodeURIComponent(pair.slice(colon + 1)) === SECRET;
    const { client_secret: _, ...logged } = form;
    log.push({
      at: new Date().toISOString(),
      basicUser: user,
      secretOk,
      form: logged,
    });
    if (!secretOk) return send(401, { error: "invalid_client" });
    if (form.grant_type === "client_credentials") {
      return send(200, {
        access_token: "probe",
        token_type: "Bearer",
        expires_in: 60,
      });
    }
    // As sts-route.ts does for the helper: a refusal would hide the composite tools.
    const token =
      form.audience === "urn:open-cowork:helper"
        ? form.subject_token
        : answer(form.subject_token, form.audience);
    if (token === undefined) return send(400, { error: "invalid_grant" });
    send(200, {
      access_token: token,
      issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
      token_type: "Bearer",
      expires_in: 300,
    });
  });
}).listen(8081);
