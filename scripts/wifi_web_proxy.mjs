// Serve the dedicated friend web gateway over HTTPS on one Mac Wi-Fi interface.
import http from "node:http";
import https from "node:https";
import { isIPv4 } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [host, mask, portArg, backendArg, tlsDir] = process.argv.slice(2);
const port = Number(portArg), backend = Number(backendArg);
const validPort = value => Number.isInteger(value) && value >= 1024 && value <= 65535;
if (!isIPv4(host) || !validPort(port) || !validPort(backend) || !tlsDir || port === backend ||
    [1420, 1425, 18001].includes(backend)) throw new Error("Wi-Fi 주소와 친구 전용 포트를 확인하세요.");

function ipv4Number(ip) {
  return ip.split(".").reduce((value, part) => value * 256 + Number(part), 0);
}
const prefix = /^\d{1,2}$/.test(mask) ? Number(mask) : null;
const maskBits = prefix !== null && prefix >= 1 && prefix <= 32
  ? (0xffffffff << (32 - prefix)) >>> 0 : isIPv4(mask) ? ipv4Number(mask) : 0;
const address = ipv4Number(host);
const [first, second] = host.split(".").map(Number);
const minimumPrefix = first === 10 || host === "127.0.0.1" ? 8 :
  first === 172 && second >= 16 && second <= 31 ? 12 : first === 192 && second === 168 ? 16 : 33;
if (!/^1+0*$/.test(maskBits.toString(2).padStart(32, "0")) || Math.clz32(~maskBits) < minimumPrefix) {
  throw new Error("Wi-Fi 사설 네트워크 범위를 확인하세요.");
}
const authority = `${host}:${port}`, origin = "https://" + authority;
const hopHeaders = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade"]);

function endToEndHeaders(headers) {
  const connection = new Set((headers.connection || "").toLowerCase().split(",").map(name => name.trim()));
  return Object.fromEntries(Object.entries(headers).filter(([name]) =>
    !connection.has(name) && !hopHeaders.has(name) && name !== "forwarded" && name !== "x-real-ip" &&
    !name.startsWith("x-forwarded-") && !name.startsWith("proxy-")));
}

function allowed(request) {
  return request.headers.host === authority && request.url.startsWith("/") && !request.url.startsWith("//") &&
    (!request.headers.origin || request.headers.origin === origin);
}

function proxyRequest(request, upgrade = false) {
  const headers = endToEndHeaders(request.headers);
  headers.host = authority;
  if (request.headers.origin) headers.origin = request.headers.origin;
  if (upgrade) {
    headers.connection = "Upgrade";
    headers.upgrade = "websocket";
  }
  return http.request({ hostname: "127.0.0.1", port: backend, method: request.method,
    path: request.url, headers, timeout: 120_000 });
}

const server = https.createServer({ key: readFileSync(join(tlsDir, "server-key.pem")),
  cert: readFileSync(join(tlsDir, "server.pem")), minVersion: "TLSv1.2" }, (request, response) => {
  if (!allowed(request)) { response.writeHead(421).end(); return; }
  const upstream = proxyRequest(request);
  upstream.on("response", result => {
    response.writeHead(result.statusCode, endToEndHeaders(result.headers));
    result.on("error", () => response.destroy());
    response.on("close", () => result.destroy());
    result.pipe(response);
  });
  upstream.on("error", () => {
    if (response.headersSent) response.destroy();
    else response.writeHead(502).end();
  });
  upstream.on("timeout", () => upstream.destroy());
  response.on("close", () => upstream.destroy());
  request.on("error", () => upstream.destroy());
  request.pipe(upstream);
});

server.on("upgrade", (request, socket, head) => {
  if (!allowed(request) || request.method !== "GET" || request.url !== "/ws" ||
      request.headers.origin !== origin || request.headers.upgrade?.toLowerCase() !== "websocket") {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }
  const upstream = proxyRequest(request, true);
  socket.on("error", () => upstream.destroy());
  socket.on("close", () => upstream.destroy());
  upstream.on("upgrade", (response, remote, upstreamHead) => {
    const headers = endToEndHeaders(response.headers);
    const lines = ["HTTP/1.1 101 Switching Protocols", "Connection: Upgrade", "Upgrade: websocket"];
    for (const [name, value] of Object.entries(headers)) {
      for (const part of Array.isArray(value) ? value : [value]) lines.push(name + ": " + part);
    }
    remote.on("error", () => socket.destroy());
    remote.on("close", () => socket.destroy());
    socket.on("close", () => remote.destroy());
    socket.write(lines.join("\r\n") + "\r\n\r\n");
    if (upstreamHead.length) socket.write(upstreamHead);
    if (head.length) remote.write(head);
    socket.pipe(remote).pipe(socket);
  });
  upstream.on("response", response => {
    response.resume();
    socket.end(`HTTP/1.1 ${response.statusCode} Rejected\r\nConnection: close\r\n\r\n`);
  });
  upstream.on("error", () => socket.destroy());
  upstream.on("timeout", () => upstream.destroy());
  upstream.end();
});

const clients = new Set();
server.on("connection", socket => {
  const ip = socket.remoteAddress;
  if (!isIPv4(ip) || (ipv4Number(ip) & maskBits) !== (address & maskBits)) { socket.destroy(); return; }
  clients.add(socket);
  socket.on("close", () => clients.delete(socket));
});
server.on("error", error => {
  console.error("Wi-Fi HTTPS 연결을 열 수 없습니다.", error.code || "");
  process.exitCode = 1;
});
server.listen(port, host, () => console.log("READY"));
function stop() {
  server.close();
  for (const socket of clients) socket.destroy();
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
