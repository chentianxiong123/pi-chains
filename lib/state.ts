import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { homedir } from "node:os";
import { debug, keyOf } from "./core.js";
import type { ResilienceConfig } from "./config.js";
import type { Health, CoolingEntry } from "./health.js";
import type { ScoreBoard, ScoreSample } from "./score.js";

// ============================================================================
// lib/state.ts —— 跨进程共享的全局模型健康/评分/降级状态
//
// 类似网关的全局账本：按 provider/model 存
//   - 带时间戳的样本（成功/失败/首字耗时），用于动态评分 + 时间窗降级判断
//   - consecutiveFailures / coolingUntil / lastError
// 存到共享 JSON 文件（默认 ~/.pi/pi-chains-state.json，可用 PI_CHAINS_STATE 或
// config.degrade.statePath 覆盖）。多 pi 进程/会话读写同一份。
//
// 并发策略：
//   - 读：内存缓存 + 文件 mtime/size 变化时刷新（路由判断前自动刷新）
//   - 写：锁文件（open wx）+ 读取最新文件 + 修改 + 临时文件 rename 原子替换
//   - 锁超时/写失败：fail-open，只更新本进程内存并记 debug，不阻断请求
// ============================================================================

const STATE_VERSION = 1;
const LOCK_STALE_MS = 5000;
const LOCK_TIMEOUT_MS = 800;

interface StoredSample {
	at: number;
	ok: boolean;
	ttftMs?: number;
}

interface ModelRecord {
	samples: StoredSample[];
	consecutiveFailures: number;
	coolingUntil: number;
	lastError?: string;
	updatedAt: number;
}

interface StateFile {
	version: number;
	models: Record<string, ModelRecord>;
}

export interface GlobalState {
	health: Health;
	scoring: ScoreBoard;
	/** 虚拟链一次成功：记样本 + 清冷却/连续失败（一次锁写） */
	recordChainSuccess(model: { provider: string; id: string } | undefined, ttftMs?: number): void;
	/** 虚拟链一次耗尽失败：记失败样本 + 连续失败 + 冷却 + 降级判断（一次锁写） */
	recordChainFailure(model: { provider: string; id: string } | undefined, error: string): void;
	resetAll(): void;
	refresh(force?: boolean): void;
	readonly filePath: string | undefined;
}

function sleepMs(ms: number): void {
	// Node/Bun 主线程可用 Atomics.wait 短暂阻塞；锁等待只有几毫秒
	try {
		const sab = new SharedArrayBuffer(4);
		Atomics.wait(new Int32Array(sab), 0, 0, ms);
	} catch {
		/* 某些运行时不允许 Atomics.wait 时直接重试 */
	}
}

function resolveStatePath(config: ResilienceConfig): string | undefined {
	if (!config.degrade.persist) return undefined;
	const env = process.env.PI_CHAINS_STATE?.trim();
	let raw = env || config.degrade.statePath?.trim() || "~/.pi/pi-chains-state.json";
	if (raw === "~") raw = homedir();
	else if (raw.startsWith("~/")) raw = `${homedir()}/${raw.slice(2)}`;
	return isAbsolute(raw) ? raw : resolve(raw);
}

function emptyState(): StateFile {
	return { version: STATE_VERSION, models: {} };
}

function cloneState(state: StateFile): StateFile {
	return JSON.parse(JSON.stringify(state)) as StateFile;
}

function normalizeState(raw: any): StateFile {
	const out = emptyState();
	const models = raw && typeof raw === "object" && raw.models && typeof raw.models === "object" ? raw.models : {};
	for (const [key, recRaw] of Object.entries(models)) {
		if (!recRaw || typeof recRaw !== "object") continue;
		const r = recRaw as any;
		const samples: StoredSample[] = Array.isArray(r.samples)
			? r.samples
				.filter((s: any) => s && typeof s.at === "number" && Number.isFinite(s.at))
				.map((s: any) => ({
					at: s.at,
					ok: s.ok === true,
					...(typeof s.ttftMs === "number" && Number.isFinite(s.ttftMs) && s.ttftMs >= 0 ? { ttftMs: s.ttftMs } : {}),
				}))
			: [];
		out.models[key] = {
			samples,
			consecutiveFailures: Number.isFinite(r.consecutiveFailures) ? Math.max(0, Math.floor(r.consecutiveFailures)) : 0,
			coolingUntil: Number.isFinite(r.coolingUntil) ? r.coolingUntil : 0,
			...(typeof r.lastError === "string" ? { lastError: r.lastError } : {}),
			updatedAt: Number.isFinite(r.updatedAt) ? r.updatedAt : 0,
		};
	}
	return out;
}

export function createGlobalState(config: ResilienceConfig): GlobalState {
	const statePath = resolveStatePath(config);
	const persist = Boolean(statePath);
	const lockPath = statePath ? `${statePath}.lock` : undefined;

	const degrade = config.degrade;
	const scoringConfig = config.scoring;
	const scoreWindow = scoringConfig.window;
	const storeCap = Math.max(scoreWindow, 100);
	const hasTimeWindow = degrade.enabled && degrade.windowMs > 0;

	let records = new Map<string, ModelRecord>();
	let loadedStamp: string | undefined;

	function stampOfFile(): string | undefined {
		if (!statePath) return undefined;
		try {
			const st = statSync(statePath);
			return `${st.mtimeMs}:${st.size}`;
		} catch {
			return undefined;
		}
	}

	function readStateFile(): StateFile {
		if (!statePath) return emptyState();
		try {
			if (!existsSync(statePath)) return emptyState();
			return normalizeState(JSON.parse(readFileSync(statePath, "utf8")));
		} catch (e) {
			debug(`state: read failed (${statePath}): ${e instanceof Error ? e.message : String(e)}`);
			return emptyState();
		}
	}

	function pruneRecord(rec: ModelRecord, now: number): boolean {
		const cutoff = hasTimeWindow ? now - degrade.windowMs : 0;
		if (cutoff > 0) rec.samples = rec.samples.filter((s) => s.at >= cutoff);
		if (rec.samples.length > storeCap) rec.samples.splice(0, rec.samples.length - storeCap);
		if (rec.coolingUntil > 0 && rec.coolingUntil <= now) rec.coolingUntil = 0;
		return rec.samples.length > 0 || rec.coolingUntil > 0 || rec.consecutiveFailures > 0;
	}

	function setRecordsFromFile(state: StateFile, now: number): void {
		const map = new Map<string, ModelRecord>();
		for (const [key, rec] of Object.entries(state.models)) {
			pruneRecord(rec, now);
			if (rec.samples.length > 0 || rec.coolingUntil > 0 || rec.consecutiveFailures > 0) map.set(key, rec);
		}
		records = map;
	}

	function refresh(_force = false): void {
		if (!persist) return;
		const now = Date.now();
		const stamp = stampOfFile();
		if (stamp === loadedStamp) return;
		if (stamp === undefined) {
			loadedStamp = undefined;
			records.clear();
			return;
		}
		setRecordsFromFile(readStateFile(), now);
		loadedStamp = stamp;
	}

	function acquireLock(): boolean {
		if (!lockPath) return true;
		const start = Date.now();
		for (;;) {
			try {
				const fd = openSync(lockPath, "wx");
				try {
					writeSync(fd, `${process.pid}:${Date.now()}`);
				} finally {
					closeSync(fd);
				}
				return true;
			} catch (e: any) {
				if (e?.code !== "EEXIST") return false;
				try {
					const st = statSync(lockPath);
					if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
						try { unlinkSync(lockPath); } catch { /* ignore */ }
						continue;
					}
				} catch {
					// 锁刚被释放，重试
				}
				if (Date.now() - start >= LOCK_TIMEOUT_MS) return false;
				sleepMs(5);
			}
		}
	}

	function releaseLock(): void {
		if (!lockPath) return;
		try { unlinkSync(lockPath); } catch { /* ignore */ }
	}

	function writeStateFile(state: StateFile): void {
		if (!statePath) return;
		mkdirSync(dirname(statePath), { recursive: true });
		const tmp = `${statePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
		writeFileSync(tmp, JSON.stringify(state), "utf8");
		renameSync(tmp, statePath);
	}

	function mutateRecord(key: string, mutate: (rec: ModelRecord, now: number) => void): void {
		const now = Date.now();
		if (!persist) {
			let rec = records.get(key);
			if (!rec) {
				rec = { samples: [], consecutiveFailures: 0, coolingUntil: 0, updatedAt: now };
				records.set(key, rec);
			}
			mutate(rec, now);
			rec.updatedAt = now;
			pruneRecord(rec, now);
			if (!(rec.samples.length > 0 || rec.coolingUntil > 0 || rec.consecutiveFailures > 0)) records.delete(key);
			return;
		}

		const locked = acquireLock();
		try {
			const latest = locked ? readStateFile() : cloneState({ version: STATE_VERSION, models: Object.fromEntries(records) });
			let rec = latest.models[key];
			if (!rec) {
				rec = { samples: [], consecutiveFailures: 0, coolingUntil: 0, updatedAt: now };
			}
			pruneRecord(rec, now);
			mutate(rec, now);
			rec.updatedAt = now;
			const alive = pruneRecord(rec, now);
			if (alive) latest.models[key] = rec;
			else delete latest.models[key];
			if (locked) {
				writeStateFile(latest);
				loadedStamp = stampOfFile();
				setRecordsFromFile(latest, now);
			} else {
				// fail-open：锁超时，仅更新本进程内存，不丢当前请求
				debug(`state: lock timeout, memory-only update for ${key}`);
				if (alive) records.set(key, rec);
				else records.delete(key);
			}
		} catch (e) {
			debug(`state: mutate failed for ${key}: ${e instanceof Error ? e.message : String(e)}`);
		} finally {
			if (locked) releaseLock();
		}
	}

	function currentRecord(key: string, now = Date.now()): ModelRecord | undefined {
		refresh();
		const rec = records.get(key);
		if (!rec) return undefined;
		pruneRecord(rec, now);
		if (!(rec.samples.length > 0 || rec.coolingUntil > 0 || rec.consecutiveFailures > 0)) {
			records.delete(key);
			return undefined;
		}
		return rec;
	}

	function recentSamples(rec: ModelRecord | undefined): StoredSample[] {
		if (!rec) return [];
		const arr = rec.samples;
		return arr.length > scoreWindow ? arr.slice(arr.length - scoreWindow) : arr;
	}

	const health: Health = {
		isHealthy(key) {
			const rec = currentRecord(key);
			return !rec || rec.coolingUntil <= Date.now();
		},
		remainingMs(key) {
			const rec = currentRecord(key);
			if (!rec) return 0;
			return Math.max(0, rec.coolingUntil - Date.now());
		},
		getCooling(key): CoolingEntry | undefined {
			const rec = currentRecord(key);
			if (!rec || rec.coolingUntil <= Date.now()) return undefined;
			return { until: rec.coolingUntil, reason: rec.lastError };
		},
		markCooling(model, reason) {
			if (!model) return;
			mutateRecord(keyOf(model), (rec, now) => {
				const ms = config.cooling.cooldownMs;
				if (ms > 0) rec.coolingUntil = Math.max(rec.coolingUntil, now + ms);
				if (reason) rec.lastError = reason;
			});
		},
		markSuccess(model) {
			// 全局状态：冷却/连续失败由 scoring.recordSuccess 一起清除并落盘，避免一次成功写两次文件
			if (!model) return;
		},
		reset(key) {
			if (key) {
				mutateRecord(key, (rec) => {
					rec.samples = [];
					rec.consecutiveFailures = 0;
					rec.coolingUntil = 0;
					rec.lastError = undefined;
				});
				return;
			}
			resetAll();
		},
		activeEntries() {
			refresh();
			const now = Date.now();
			const out: [string, CoolingEntry][] = [];
			for (const [key, rec] of Array.from(records.entries())) {
				if (rec.coolingUntil > now) out.push([key, { until: rec.coolingUntil, reason: rec.lastError }]);
			}
			return out;
		},
	};

	function resetAll(): void {
		records.clear();
		loadedStamp = stampOfFile();
		if (!persist) return;
		const locked = acquireLock();
		try {
			if (locked) {
				writeStateFile(emptyState());
				loadedStamp = stampOfFile();
			}
		} catch (e) {
			debug(`state: reset failed: ${e instanceof Error ? e.message : String(e)}`);
		} finally {
			if (locked) releaseLock();
		}
	}

	function applySuccess(rec: ModelRecord, now: number, ttftMs?: number): void {
		rec.samples.push({ at: now, ok: true, ...(typeof ttftMs === "number" && ttftMs >= 0 ? { ttftMs } : {}) });
		rec.consecutiveFailures = 0;
		rec.coolingUntil = 0;
		rec.lastError = undefined;
	}

	function applyFailure(rec: ModelRecord, now: number, error?: string, applyCooling = false): void {
		rec.samples.push({ at: now, ok: false });
		rec.consecutiveFailures++;
		if (error) rec.lastError = error;
		if (applyCooling && config.cooling.cooldownMs > 0) {
			rec.coolingUntil = Math.max(rec.coolingUntil, now + config.cooling.cooldownMs);
		}
		if (degrade.enabled) {
			const active = degrade.windowMs > 0
				? rec.samples.filter((s) => s.at >= now - degrade.windowMs)
				: rec.samples;
			if (active.length >= degrade.minSamples) {
				const failures = active.filter((s) => !s.ok).length;
				const failureRate = failures / active.length;
				if (failureRate >= degrade.failureRate || rec.consecutiveFailures >= degrade.consecutiveFailures) {
					if (degrade.cooldownMs > 0) {
						rec.coolingUntil = Math.max(rec.coolingUntil, now + degrade.cooldownMs);
					}
				}
			}
		}
	}

	const scoring: ScoreBoard = {
		strategy: scoringConfig.strategy,
		minSamples: scoringConfig.minSamples,
		window: scoringConfig.window,
		warmup: scoringConfig.warmup,

		recordSuccess(key, ttftMs) {
			mutateRecord(key, (rec, now) => applySuccess(rec, now, ttftMs));
		},
		recordFailure(key) {
			mutateRecord(key, (rec, now) => applyFailure(rec, now, undefined, false));
		},
		hasEnoughSamples(key) {
			return recentSamples(currentRecord(key)).length >= scoringConfig.minSamples;
		},
		score(key) {
			const rec = currentRecord(key);
			const samples = recentSamples(rec);
			if (samples.length < scoringConfig.minSamples) return undefined;
			const ok = samples.filter((s) => s.ok);
			const successRate = ok.length / samples.length;
			const failureRate = 1 - successRate;
			const ttfts = ok.filter((s) => typeof s.ttftMs === "number").map((s) => s.ttftMs as number);
			const avgTtftSeconds = (ttfts.length > 0 ? ttfts.reduce((a, b) => a + b, 0) / ttfts.length : 10_000) / 1000;
			const ttftPenalty = Math.min(avgTtftSeconds * scoringConfig.ttftWeight, scoringConfig.ttftPenaltyCap);
			return successRate * scoringConfig.successRateWeight - ttftPenalty - failureRate * scoringConfig.failurePenalty;
		},
		samples(key): ScoreSample[] {
			return recentSamples(currentRecord(key)).map((s) => ({
				ok: s.ok,
				...(typeof s.ttftMs === "number" ? { ttftMs: s.ttftMs } : {}),
			}));
		},
		summary(key) {
			const samples = recentSamples(currentRecord(key));
			const ok = samples.filter((s) => s.ok);
			const ttfts = ok.filter((s) => typeof s.ttftMs === "number").map((s) => s.ttftMs as number);
			return {
				samples: samples.length,
				successes: ok.length,
				successRate: samples.length > 0 ? ok.length / samples.length : null,
				avgTtftMs: ttfts.length > 0 ? ttfts.reduce((a, b) => a + b, 0) / ttfts.length : null,
				score: scoring.score(key) ?? null,
			};
		},
		reset() {
			resetAll();
		},
	};

	return {
		health,
		scoring,
		recordChainSuccess(model, ttftMs) {
			if (!model) return;
			mutateRecord(keyOf(model), (rec, now) => applySuccess(rec, now, ttftMs));
		},
		recordChainFailure(model, error) {
			if (!model) return;
			mutateRecord(keyOf(model), (rec, now) => applyFailure(rec, now, error, true));
		},
		resetAll,
		refresh,
		filePath: statePath,
	};
}
