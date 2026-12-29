// ============================================================================
// lib/classify.ts —— 失败分类（简化版）
// 优先级：数字 HTTP 状态码 > 结构化 body type > 网络错误码 > 文本兜底。
// 只回答一件事：这个错误值不值得在同模型内重试。
// ============================================================================

export type FailureKind = "rate-limit" | "server" | "timeout" | "network" | "auth" | "abort" | "client" | "custom" | "unknown";

export interface FailureClassification {
	kind: FailureKind;
	retryable: boolean;
}

/** 可由 config.retry 配置的分类规则（全部可配） */
export interface ClassifyRules {
	retryStatus?: number[];
	fatalStatus?: number[];
	retryKeywords?: string[];
	fatalKeywords?: string[];
}

function parseErrorBody(text: string): { type?: string } {
	const start = text.indexOf("{");
	if (start < 0) return {};
	try {
		const obj = JSON.parse(text.slice(start));
		const e = (obj as { error?: unknown })?.error ?? obj;
		if (e && typeof e === "object") {
			const t = (e as { type?: unknown }).type;
			return { type: typeof t === "string" ? t : undefined };
		}
	} catch {
		/* 不是 JSON */
	}
	return {};
}

const KNOWN_HTTP_STATUS = new Set([
	400, 401, 403, 404, 405, 408, 409, 413, 422, 425, 429, 451,
	500, 502, 503, 504, 507, 508, 509, 524, 529,
]);

function statusFromText(text: string): number | undefined {
	const m = text.match(/(?:^|\D)([1-5]\d\d)(?:\D|$)/);
	if (!m) return undefined;
	const code = Number(m[1]);
	return KNOWN_HTTP_STATUS.has(code) ? code : undefined;
}

export function classifyFailure(error: string, statusCode?: number, rules?: ClassifyRules): FailureClassification {
	const text = error || "";
	const lower = text.toLowerCase();
	const status = Number.isFinite(statusCode) ? Number(statusCode) : statusFromText(text);
	const fatalStatus = rules?.fatalStatus ?? [];
	const retryStatus = rules?.retryStatus ?? [];
	const fatalKeywords = (rules?.fatalKeywords ?? []).map((k) => k.toLowerCase()).filter(Boolean);
	const retryKeywords = (rules?.retryKeywords ?? []).map((k) => k.toLowerCase()).filter(Boolean);

	if (lower.includes("aborterror") || lower.includes("operation was aborted") || lower.includes("request was aborted")) {
		return { kind: "abort", retryable: false };
	}

	// 可配：致命关键词最高优先级（覆盖内置判断）
	if (fatalKeywords.some((k) => lower.includes(k))) {
		return { kind: "client", retryable: false };
	}

	// ① 数字 HTTP 状态码
	if (status !== undefined) {
		if (fatalStatus.includes(status)) return { kind: "client", retryable: false };
		if (status === 401 || status === 403) return { kind: "auth", retryable: false };
		if (status === 429) return { kind: "rate-limit", retryable: true };
		if (status === 408) return { kind: "timeout", retryable: true };
		if (status >= 500) return { kind: "server", retryable: true };
		if (retryStatus.includes(status)) return { kind: "custom", retryable: true };
		return { kind: "client", retryable: false };
	}

	// ② 结构化 body type
	const bodyType = parseErrorBody(text).type?.toLowerCase();
	if (bodyType) {
		if (bodyType.includes("quota") || bodyType.includes("billing") || bodyType.includes("budget") || bodyType.includes("rate") || bodyType.includes("too_many")) {
			return { kind: "rate-limit", retryable: true };
		}
		if (bodyType.includes("auth") || bodyType.includes("api_key") || bodyType.includes("token") || bodyType.includes("permission")) {
			return { kind: "auth", retryable: false };
		}
		if (bodyType.includes("overloaded") || bodyType.includes("internal") || bodyType.includes("api_error") || bodyType.includes("unavailable")) {
			return { kind: "server", retryable: true };
		}
		if (bodyType.includes("timeout") || bodyType.includes("timed_out")) return { kind: "timeout", retryable: true };
	}

	// ③ 网络错误
	if (
		lower.includes("econnrefused") || lower.includes("econnreset") || lower.includes("enotfound") ||
		lower.includes("ehostunreach") || lower.includes("enetunreach") || lower.includes("epipe") ||
		lower.includes("socket hang up") || lower.includes("fetch failed")
	) {
		return { kind: "network", retryable: true };
	}

	// 可配：额外可重试关键词（在内置文本兜底之前）
	if (retryKeywords.some((k) => lower.includes(k))) {
		return { kind: "custom", retryable: true };
	}

	// ④ 文本兜底
	if (lower.includes("insufficient_quota") || lower.includes("insufficient quota") || lower.includes("rate limit") || lower.includes("too many requests")) {
		return { kind: "rate-limit", retryable: true };
	}
	if (lower.includes("invalid api key") || lower.includes("invalid token") || lower.includes("unauthorized") || lower.includes("forbidden") || lower.includes("no api key")) {
		return { kind: "auth", retryable: false };
	}
	if (lower.includes("etimedout") || lower.includes("timed out") || lower.includes("timeout")) {
		return { kind: "timeout", retryable: true };
	}
	if (lower.includes("connection refused") || lower.includes("connection error") || lower.includes("dns lookup failed")) {
		return { kind: "network", retryable: true };
	}
	if (lower.includes("502") || lower.includes("503") || lower.includes("504")) {
		return { kind: "server", retryable: true };
	}
	if (lower.includes("registry auth temporarily unavailable") || lower.includes("credential store temporarily unavailable")) {
		return { kind: "timeout", retryable: true };
	}

	return { kind: "unknown", retryable: false };
}
