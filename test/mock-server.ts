/**
 * test/mock-server.ts —— E2E 假供应商（本地 HTTP server，不真用 LLM）
 * 按请求里的 model 字段分别走脚本：>=400 返回错误，200 返回 SSE "PONG"。
 */
import { createServer, type Server } from "node:http";

export interface MockServer {
	getCalls(model?: string): number;
	listen(): Promise<string>;
	close(): Promise<void>;
}

export function createMockServer(options: { script?: number[]; byModel?: Record<string, number[]> }): MockServer {
	let totalCalls = 0;
	const modelCalls = new Map<string, number>();
	const defaultScript = options.script ?? [200];
	const byModel = options.byModel ?? {};

	const server: Server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => { body += chunk; });
		req.on("end", () => {
			totalCalls++;
			let model = "";
			try { model = String(JSON.parse(body)?.model ?? ""); } catch { /* ignore */ }
			const n = (modelCalls.get(model) ?? 0) + 1;
			modelCalls.set(model, n);
			const script = byModel[model] ?? defaultScript;
			const code = script[Math.min(n - 1, script.length - 1)];

			if (code >= 400) {
				res.writeHead(code, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: `mock ${code}`, type: "mock_error" } }));
				return;
			}

			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			const chunk = (delta: unknown, finish: string | null) =>
				`data: ${JSON.stringify({ id: "mock-1", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
			res.write(chunk({ role: "assistant", content: "" }, null));
			res.write(chunk({ content: "PONG" }, null));
			res.write(chunk({}, "stop"));
			res.end("data: [DONE]\n\n");
		});
	});

	return {
		getCalls: (model?: string) => (model ? modelCalls.get(model) ?? 0 : totalCalls),
		listen: () =>
			new Promise<string>((resolve) => {
				server.listen(0, "127.0.0.1", () => {
					const addr = server.address() as { port: number };
					resolve(`http://127.0.0.1:${addr.port}/v1`);
				});
			}),
		close: () => new Promise<void>((r) => server.close(() => r())),
	};
}
