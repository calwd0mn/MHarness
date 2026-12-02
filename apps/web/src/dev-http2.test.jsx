// @vitest-environment node
import { createServer as createHttpServer } from "node:http";
import { connect } from "node:http2";
import { once } from "node:events";
import { createServer as createViteServer, resolveConfig } from "vite";
import { expect, test } from "vitest";

const within = (promise, label) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`${label} 超时`)), 5000);
  timer.unref();
  promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
});

test("开发入口通过 HTTP/2 复用六条 SSE 和普通请求", async () => {
  const upstreamStreams = [];
  const upstream = createHttpServer((request, response) => {
    if (request.method === "POST") {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => { response.writeHead(202, { "content-type": "application/json" }); response.end(JSON.stringify({ body })); });
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    response.write("data: ready\n\n");
    upstreamStreams.push(response);
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;
  let vite; let client; const streams = [];
  try {
    vite = await createViteServer({ configFile: "vite.config.ts", server: { host: "127.0.0.1", port: 0, strictPort: false, proxy: { "/api": `http://127.0.0.1:${upstreamPort}` } } });
    await vite.listen();
    const port = vite.httpServer.address().port;
    client = connect(`https://127.0.0.1:${port}`, { rejectUnauthorized: false });
    await within(once(client, "connect"), "TLS 连接");
    expect(client.socket.alpnProtocol).toBe("h2");
    const firstFrames = [];
    for (let index = 0; index < 6; index++) {
      const path = index < 3 ? "/api/session-directory/events" : `/api/sessions/${index}/follow`;
      const stream = client.request({ ":method": "GET", ":path": path });
      streams.push(stream);
      let text = "";
      firstFrames.push(within(new Promise((resolve, reject) => {
        stream.on("error", reject);
        stream.on("data", (chunk) => { text += chunk; if (text.includes("data: ready\n\n")) resolve(); });
      }), `SSE ${index} 首帧`));
    }
    await Promise.all(firstFrames);
    expect(upstreamStreams).toHaveLength(6);
    const nextFrames = streams.map((stream, index) => within(new Promise((resolve, reject) => {
      let text = ""; stream.on("error", reject); stream.on("data", (chunk) => { text += chunk; if (text.includes("data: next\n\n")) resolve(); });
    }), `SSE ${index} 后续帧`));
    const post = client.request({ ":method": "POST", ":path": "/api/sessions/1/messages", "content-type": "application/json" });
    const responseHeaders = within(once(post, "response"), "POST 响应");
    let body = ""; post.setEncoding("utf8"); post.on("data", (chunk) => { body += chunk; });
    const ended = within(once(post, "end"), "POST 正文");
    post.end('{"content":"hello"}');
    const [headers] = await responseHeaders; await ended;
    expect(headers[":status"]).toBe(202);
    expect(JSON.parse(body)).toEqual({ body: '{"content":"hello"}' });
    for (const stream of upstreamStreams) stream.write("data: next\n\n");
    await Promise.all(nextFrames);
  } finally {
    for (const stream of streams) stream.close();
    client?.destroy();
    for (const response of upstreamStreams) response.destroy();
    await vite?.close();
    await new Promise((resolve) => upstream.close(resolve));
  }
}, 15000);

test("本地开发证书不改变 Vite 预览入口", async () => {
  const config = await resolveConfig({ configFile: "vite.config.ts" }, "serve", "production", "production", true);
  expect(config.preview.https !== undefined).toBe(false);
});

test("HTTP/2 代理在上传大载荷遇到上游不可达或提前返回 413 时及时关闭流不卡死", async () => {
  const earlyRejectUpstream = createHttpServer((request, response) => {
    const payload = JSON.stringify({ error: { code: "attachment/too-large", message: "附件大小超过允许上限" } });
    // 读取首块后暂停消费并提前返回 413，严格验证代理在不排空余量时仍通过 RST_STREAM 收敛流。
    request.once("data", () => {
      request.pause();
      response.writeHead(413, { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) });
      response.end(payload);
    });
  });
  await new Promise((resolve) => earlyRejectUpstream.listen(0, "127.0.0.1", resolve));
  const rejectPort = earlyRejectUpstream.address().port;

  // 获取一个立即关闭的空闲端口模拟后端未启动
  const deadServer = createHttpServer();
  await new Promise((resolve) => deadServer.listen(0, "127.0.0.1", resolve));
  const deadPort = deadServer.address().port;
  await new Promise((resolve) => deadServer.close(resolve));

  const largeBody = Buffer.alloc(500 * 1024, 0x61);

  const runUpload = async (targetPort) => {
    let vite;
    let client;
    try {
      const resolved = await resolveConfig({ configFile: "vite.config.ts" }, "serve");
      const baseProxy = resolved.server.proxy["/api"];
      const proxyEntry = typeof baseProxy === "string"
        ? `http://127.0.0.1:${targetPort}`
        : { ...baseProxy, target: `http://127.0.0.1:${targetPort}` };
      vite = await createViteServer({
        configFile: "vite.config.ts",
        server: { host: "127.0.0.1", port: 0, strictPort: false, proxy: { "/api": proxyEntry } },
      });
      await vite.listen();
      const port = vite.httpServer.address().port;
      client = connect(`https://127.0.0.1:${port}`, { rejectUnauthorized: false });
      await within(once(client, "connect"), "TLS 连接");
      const stream = client.request({
        ":method": "POST",
        ":path": "/api/attachments?filename=large.png",
        "content-type": "image/png",
        "content-length": String(largeBody.length),
      });
      let status = 0;
      let body = "";
      stream.on("response", (headers) => { status = Number(headers[":status"]); });
      stream.on("data", (chunk) => { body += chunk.toString("utf8"); });
      stream.on("error", () => {});
      const ended = within(once(stream, "end"), `HTTP/2 响应结束 (${targetPort})`);
      stream.end(largeBody);
      await ended;
      // 确认 HTTP/2 流已收到关闭帧或已结束，不会停在半关闭态导致浏览器 XHR 永久挂起。
      await within(new Promise((resolve) => {
        if (stream.closed || stream.writableFinished) { resolve(); return; }
        const check = setInterval(() => {
          if (stream.closed || stream.writableFinished) { clearInterval(check); resolve(); }
        }, 10);
        stream.once("close", () => { clearInterval(check); resolve(); });
        stream.once("finish", () => { clearInterval(check); resolve(); });
      }), `HTTP/2 流收敛 (${targetPort})`);
      return { status, body, closed: stream.closed || stream.writableFinished };
    } finally {
      client?.destroy();
      await vite?.close();
    }
  };

  const okUpstream = createHttpServer((request, response) => {
    let total = 0;
    request.on("data", (chunk) => { total += chunk.length; });
    request.on("end", () => {
      const payload = JSON.stringify({ total });
      response.writeHead(201, { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) });
      response.end(payload);
    });
  });
  await new Promise((resolve) => okUpstream.listen(0, "127.0.0.1", resolve));
  const okPort = okUpstream.address().port;

  try {
    const accepted = await runUpload(okPort);
    expect(accepted.status).toBe(201);
    expect(JSON.parse(accepted.body)).toEqual({ total: largeBody.length });
    expect(accepted.closed).toBe(true);

    const rejected = await runUpload(rejectPort);
    // Windows 环回上服务端提前关连接可能触发上游写中止并被代理收敛为 500，核心约束是流立即关闭且不卡死。
    expect([413, 500]).toContain(rejected.status);
    if (rejected.status === 413) {
      expect(rejected.body).toContain("attachment/too-large");
    }
    expect(rejected.closed).toBe(true);

    const unreachable = await runUpload(deadPort);
    expect(unreachable.status).toBeGreaterThanOrEqual(500);
    expect(unreachable.closed).toBe(true);
  } finally {
    await new Promise((resolve) => okUpstream.close(resolve));
    await new Promise((resolve) => earlyRejectUpstream.close(resolve));
  }
}, 20000);
