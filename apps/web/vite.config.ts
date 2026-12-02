import { constants as http2Constants, type ServerHttp2Stream } from "node:http2";
import type { IncomingMessage } from "node:http";
import react from "@vitejs/plugin-react";
import basicSsl from "@vitejs/plugin-basic-ssl";
import { defineConfig } from "vite";
import { localConfig } from "../../config/local.ts";

interface MaybeHttp2Request extends IncomingMessage {
  readonly stream?: ServerHttp2Stream;
}

const watchedHttp2Streams = new WeakSet<ServerHttp2Stream>();

/**
 * 响应已刷出但 HTTP/2 客户端上传流仍处于半关闭态时，按 RFC 9113 §8.1 发送 `RST_STREAM(NO_ERROR)`，
 * 避免浏览器 XHR 在发完初始流控窗口（128 KiB）后无限等待 `WINDOW_UPDATE` 导致上传进度永久卡死。
 */
function closeIncompleteHttp2Upload(req: IncomingMessage): void {
  const h2Stream = (req as MaybeHttp2Request).stream;
  if (!h2Stream || watchedHttp2Streams.has(h2Stream)) return;
  watchedHttp2Streams.add(h2Stream);
  const finish = () => {
    if (req.complete || h2Stream.destroyed || h2Stream.closed) return;
    h2Stream.close(http2Constants.NGHTTP2_NO_ERROR);
  };
  if (h2Stream.writableFinished) {
    finish();
  } else {
    h2Stream.once("finish", finish);
  }
}

export default defineConfig(({ command, isPreview }) => ({
  plugins: [react(), ...(command === "serve" && !isPreview ? [basicSsl()] : [])],
  server: {
    ...localConfig.web,
    strictPort: true,
    proxy: {
      [localConfig.apiPrefix]: {
        target: `http://${localConfig.server.host}:${localConfig.server.port}`,
        configure(proxy) {
          proxy.on("proxyRes", (proxyRes, req) => {
            if ((proxyRes.statusCode ?? 0) >= 400) {
              closeIncompleteHttp2Upload(req);
            }
          });
          proxy.on("error", (_err, req) => {
            closeIncompleteHttp2Upload(req);
          });
        },
      },
    },
  },
}));
