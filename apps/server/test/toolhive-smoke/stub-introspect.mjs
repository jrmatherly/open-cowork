// Stands in for open-cowork's RFC 7662 endpoint in the ToolHive smoke test.
import { createServer } from "node:http";

const ISS = "https://cowork.example.com";
const AUD = `${ISS}/mcp/agent/connections/tools`;
const SECRET = process.env.CLIENT_SECRET ?? "smoke-secret";
const member = ["cowork_users", "smoke-allow"];
const TOKENS = {
  "t-allow": { sub: "u-allow", client_id: "openwork-desktop", groups: member },
  "t-allow-2": {
    sub: "u-allow",
    client_id: "openwork-desktop",
    groups: member,
  },
  "t-other": { sub: "u-other", client_id: "openwork-desktop", groups: member },
  "t-deny": {
    sub: "u-deny",
    client_id: "openwork-desktop",
    groups: ["cowork_users"],
  },
  "t-auto": { sub: "u-allow", client_id: "automation:a1", groups: member },
  "t-artifact": {
    sub: "u-allow",
    client_id: "artifact:u-allow",
    groups: member,
    scope: "mcp:read",
  },
  // A desktop's page credential (D108).
  "t-page": {
    sub: "u-allow",
    client_id: "app-host:u-allow",
    groups: member,
    scope: "mcp:read",
  },
  "t-ws": { sub: "u-allow", client_id: "workspace:w1", groups: member },
  // D47 block scopes, as introspection adds them to an agent's token.
  "t-block-tool": {
    sub: "u-allow",
    client_id: "automation:a1",
    groups: member,
    scope: "mcp:read mcp:write resource-stub_show_app",
  },
  "t-block-backend": {
    sub: "u-allow",
    client_id: "openwork-desktop",
    groups: member,
    scope: "mcp:read mcp:write block-backend:resource-stub",
  },
  "t-alice": { sub: "u-alice", client_id: "openwork-desktop", groups: member },
  // The skill canary: no user, no groups.
  "t-canary": {
    sub: "open-cowork-canary",
    client_id: "open-cowork-canary",
    groups: [],
  },
  "t-bob": {
    sub: "u-bob",
    client_id: "openwork-desktop",
    groups: ["cowork_users"],
  },
};

/** A token exchange/run.ts made up, in the form our server parses: `ocw_m_<who>-<kind>-000…`. */
function memberClaims(token) {
  const m = /^ocw_m_([a-z0-9]+)-(desktop|automation)-0+$/.exec(token);
  if (m === null) return undefined;
  return {
    sub: `u-${m[1]}`,
    client_id: m[2] === "desktop" ? "openwork-desktop" : "automation:a1",
    groups: member,
  };
}

const expected = `Basic ${Buffer.from(`vmcp-tools:${SECRET}`).toString("base64")}`;

createServer((req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.method === "GET" && req.url === "/oauth/jwks")
    return send(200, { keys: [] });
  if (req.method !== "POST" || req.url !== "/oauth/introspect")
    return send(404, { error: "not_found" });
  if (req.headers.authorization !== expected)
    return send(401, { error: "invalid_client" });
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    const token = new URLSearchParams(raw).get("token") ?? "";
    const claims = TOKENS[token] ?? memberClaims(token);
    if (claims === undefined) return send(200, { active: false });
    const now = Math.floor(Date.now() / 1000);
    send(200, {
      active: true,
      iss: ISS,
      aud: AUD,
      exp: now + 3600,
      iat: now,
      scope: "mcp:read mcp:write",
      email: `${claims.sub}@example.com`,
      name: claims.sub,
      ...claims,
    });
  });
}).listen(8080);
