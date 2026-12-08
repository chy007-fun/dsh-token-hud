/**
 * dsh-token-hud — 全局实时 Token HUD（host 半边）。
 *
 * 监听所有会话的 `session/event` 流，按滚动窗口估算每个会话的实时输出速度
 * （tok/s，字符启发式，提供方上报 usage 时校正为精确值），维护运行/重试/工具
 * 状态，并通过 webServer 暴露只读 HTTP 端点供客户端悬浮窗轮询。
 *
 * 纯内存、零持久化、零提示词注入：不写任何文件，不进会话日志。
 */
import z from '@deepseek-ai/schemastery';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

export const name = 'token-hud';
export const inject = ['webServer'];

export const Config = z.object({
	apiPath: z.string().default('/token-hud/v1').description('Same-origin read-only API prefix.'),
	charsPerToken: z.number().min(1).max(20).default(4).description('Approximate non-CJK characters per token.'),
	cjkTokensPerChar: z.number().min(0.25).max(3).default(1).description('Approximate tokens per CJK character.'),
	windowMs: z.natural().min(1000).max(60000).default(5000).description('Rolling TPS measurement window.'),
	idleTtlMs: z.natural().min(15000).max(3600000).default(180000).description('Evict idle sessions after this long.'),
});

/**
 * CJK（含假名/谚文）码点判定：这些字符按 ~1 token/字 估算，其余按 charsPerToken。
 * 用全局版一次 match 数出 CJK 字数，比逐字符 .test() 快约 4.7 倍（chunk 热路径）。
 */
const CJK_RANGES_G = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;

/** 单次读会话库文件的头部字节数：首行仅约 200 字节，64KB 足够解压出首行。 */
const STORE_HEAD_BYTES = 65536;
/** 单会话样本数硬上限（安全网，正常由窗口裁剪把样本压到几百个）。 */
const MAX_SAMPLES_PER_SESSION = 5000;

function makeSession(id) {
	return {
		id,
		status: 'idle', // idle | running | streaming | tool | retrying
		samples: [], // { t, tokens } 滚动窗口样本
		turnOutput: 0,
		sessionOutput: 0,
		stepEstimate: 0,
		turnStartedAt: null,
		lastChunkAt: null,
		lastEventAt: 0,
		model: null,
		provider: null,
		untaggedTokens: 0, // 模型未知时流入的估算 token，模型确定后回填聚合表
		// 会话标签：工作区目录名 + agent 预设（取自宿主 session 元数据 / 会话库首行）。
		// 非阻断、字段可缺省——宿主没给就留 null，HUD 只少一个标签，不影响计数。
		cwd: null, // 完整工作区路径，如 C:\Users\Alex Wang\Documents\DSH
		preset: null, // agent 预设，如 minimal / ops-ptc
		labelAttempts: 0, // 标签提取尝试次数（有上限，避免抓不到时每个事件都重跑探测）
	};
}

/**
 * 从宿主给出的会话/agent 元数据里尽力提取「工作区路径 + agent 预设」。
 * 字段名跨版本不稳（可能在顶层、session 下、或 meta/context 里），这里做多点探测，
 * 只取能识别到的，取不到就返回 null——绝不抛错、绝不阻断计数主链路。
 */
function extractLabel(source) {
	if (source === null || typeof source !== 'object') return { cwd: null, preset: null };
	// 元数据可能挂在 source 任意一层（session / meta / context / options / agent…）。
	// 做一次**有界深度优先遍历**（深度 ≤3、访问节点数有上限），把所有对象节点收集进池，
	// 再逐节点探测 cwd / preset 字段名——子代理（delegated agent）的字段层级深，靠固定
	// 几个点位探测抓不到，这里放宽到整棵对象树。绝不抛错、绝不阻断计数主链路。
	const pool = [];
	const seen = new Set();
	let budget = 200; // 访问节点上限，防宿主对象图过大导致卡顿
	(function walk(node, depth) {
		if (node === null || typeof node !== 'object' || budget <= 0 || seen.has(node)) return;
		seen.add(node);
		budget--;
		pool.push(node);
		if (depth <= 0) return;
		for (const key of Object.keys(node)) {
			try { walk(node[key], depth - 1); } catch {}
		}
	})(source, 3);
	let cwd = null;
	let preset = null;
	for (const obj of pool) {
		if (cwd === null) {
			for (const key of ['cwd', 'workspace', 'workspacePath', 'workingDirectory', 'dir', 'directory']) {
				const v = obj[key];
				if (typeof v === 'string' && v !== '') { cwd = v; break; }
			}
		}
		if (preset === null) {
			// 只认 preset 语义明确的键名；故意不含 'agent'——宿主某层的 agent 可能是
			// agent 名称字符串，误当预设展示会误导。
			for (const key of ['agentPreset', 'preset', 'agentPresetName', 'presetName']) {
				const v = obj[key];
				if (typeof v === 'string' && v !== '') { preset = v; break; }
			}
		}
		if (cwd !== null && preset !== null) break;
	}
	return { cwd, preset };
}

/** 工作区展示名：取路径最后一段目录名（把 C:\...\Documents\DSH 压成 DSH）。 */
function shortWorkspace(cwd) {
	if (typeof cwd !== 'string' || cwd === '') return null;
	const norm = cwd.replace(/[\\/]+$/, '');
	const seg = norm.split(/[\\/]/).pop();
	return seg || norm;
}

/**
 * 从 zstd 压缩片段里流式解出**首行**，解压到第一个换行即停（不整文件解压）。
 * 实测：整文件解压 23.9ms / 8MB → 流式首行 3.6ms（6.6×），输出逐字节一致。
 * 失败一律 resolve(null)，绝不抛错。
 */
function firstLineFromZstd(head) {
	return new Promise((resolve) => {
		let settled = false;
		const done = (value) => { if (!settled) { settled = true; resolve(value); } };
		try {
			const d = zlib.createZstdDecompress();
			let buf = '';
			d.on('data', (chunk) => {
				buf += chunk.toString('utf8');
				const i = buf.indexOf('\n');
				if (i >= 0) { d.destroy(); done(buf.slice(0, i)); }
			});
			d.on('end', () => done(buf.split('\n')[0] ?? ''));
			d.on('error', () => done(null));
			d.end(head);
		} catch { done(null); }
	});
}

/**
 * 从会话库首行元数据读「工作区 + 预设」——宿主事件对象抓不到标签时的可靠回退。
 * 路径：~/.dsh/sessions/<工作区目录名>/<session-id>/session.v4.jsonl.zstd 首行。
 * 首行 JSON 形如 {"type":"session","version":4,"id":"...","cwd":"C:\\...","agentPreset":"ops-ptc",...}。
 *
 * **异步 + 只读头部**：只读前 STORE_HEAD_BYTES 字节并流式解到首行，
 * 不在 chunk 事件热路径上做整文件同步解压（那是 8MB/16-24ms 的阻塞 I/O）。
 * 失败一律 resolve(null)，绝不抛错、绝不阻断计数主链路。
 */
async function readStoreFirstLine(sessionId) {
	const root = path.join(os.homedir(), '.dsh', 'sessions');
	let wsDirs;
	try { wsDirs = await fs.promises.readdir(root); } catch { return null; }
	for (const wsDir of wsDirs) {
		const candidate = path.join(root, wsDir, sessionId, 'session.v4.jsonl.zstd');
		let fh;
		try { fh = await fs.promises.open(candidate, 'r'); } catch { continue; } // 该工作区下没有此会话
		try {
			const head = Buffer.alloc(STORE_HEAD_BYTES);
			const { bytesRead } = await fh.read(head, 0, STORE_HEAD_BYTES, 0);
			return await firstLineFromZstd(head.subarray(0, bytesRead));
		} catch {
			return null;
		} finally {
			await fh.close().catch(() => {});
		}
	}
	return null;
}

/** 会话库标签缓存：sessionId -> { cwd, preset, pending }。prune 时一并清理，避免无限增长。 */
const storeLabelCache = new Map();

function finiteNumber(value) {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * 裁剪滚动窗口样本：丢弃早于 cutoff 的样本，并保证总数不超过 max（内存上界）。
 * 写入侧（addTokens）与读取侧（tps）共用，保证无论有没有人轮询，样本都不会无限增长。
 */
function trimSamples(samples, cutoff, max) {
	while (samples.length > 0 && samples[0].t < cutoff) samples.shift();
	if (samples.length > max) samples.splice(0, samples.length - max);
	return samples;
}

class Hud {
	constructor(ctx, config) {
		this.ctx = ctx;
		this.config = config;
		this.sessions = new Map();
		this.models = new Map(); // model -> { model, provider, outputTokens, peakTps } 进程级聚合，重启清零
		this.evictedOutput = 0; // 被清理会话的累计输出，并入全局总量
		this.liveFramesSeen = false; // 见到 agent/assistant-stream 帧后，停用旧版 chunk 通道防双计
		this.apiPath = config.apiPath.replace(/\/$/, '');
	}

	estimate(text) {
		if (typeof text !== 'string' || text === '') return 0;
		const cjk = text.match(CJK_RANGES_G)?.length ?? 0;
		const other = text.length - cjk;
		return cjk * this.config.cjkTokensPerChar + other / this.config.charsPerToken;
	}

	/** 取（或建）模型聚合行；tokens 可为负（usage 校正回退），下限 0。 */
	addModelTokens(model, provider, tokens) {
		let entry = this.models.get(model);
		if (entry === undefined) {
			entry = { model, provider: null, outputTokens: 0, peakTps: 0 };
			this.models.set(model, entry);
		}
		if (provider && entry.provider !== provider) entry.provider = provider;
		if (tokens !== 0) entry.outputTokens = Math.max(0, entry.outputTokens + tokens);
		return entry;
	}

	addTokens(session, tokens, at) {
		if (!(tokens > 0)) return;
		session.turnOutput += tokens;
		session.sessionOutput += tokens;
		session.samples.push({ t: at, tokens });
		session.lastChunkAt = at;
		// 写入侧摊还裁剪：顺手丢弃滑出窗口的样本。**不依赖 HTTP 轮询**——否则没人打开
		// HUD（或标签页隐藏）时 samples 无限增长（实测推算 ~9.6MB/小时/会话）。
		trimSamples(session.samples, at - this.config.windowMs, MAX_SAMPLES_PER_SESSION);
		if (session.model !== null) this.addModelTokens(session.model, session.provider, tokens);
		else session.untaggedTokens += tokens;
	}

	onEvent(session, event) {
		session.lastEventAt = event.time;
		switch (event.type) {
			case 'turn/start':
				session.status = 'running';
				session.turnOutput = 0;
				session.turnStartedAt = event.time;
				break;
			case 'step/start':
				session.status = 'running';
				session.stepEstimate = 0;
				break;
			case 'assistant/chunk': {
				// 0.1.2-rc.x 通道：新版（0.1.5-rc.2+，format v2）把逐 delta 流挪进了
				// `agent/assistant-stream` 帧通道，session log 只在尝试结束落一个完整
				// `assistant/attempt`。两通道互斥；一旦见到帧，本通道一律忽略防双计。
				if (this.liveFramesSeen) break;
				const chunk = event.data?.chunk;
				if (!chunk) break;
				let text = '';
				if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') text = chunk.text ?? '';
				else if (chunk.type === 'tool-call-delta') text = chunk.argumentsDelta ?? '';
				const tokens = this.estimate(text);
				if (tokens > 0) {
					session.stepEstimate += tokens;
					this.addTokens(session, tokens, event.time);
					session.status = 'streaming';
				}
				break;
			}
			case 'assistant/message': {
				const source = event.data?.message?.source;
				const stepModel = typeof source?.model === 'string' && source.model !== '' ? source.model : session.model;
				const stepProvider = typeof source?.provider === 'string' && source.provider !== '' ? source.provider : session.provider;
				// 模型已知：把流式期间攒下的未归属 token 回填进聚合表。
				if (stepModel !== null && session.untaggedTokens > 0) {
					this.addModelTokens(stepModel, stepProvider, session.untaggedTokens);
					session.untaggedTokens = 0;
				}
				// 提供方 usage 到达：把本步估算校正为精确输出 token 数（聚合表同步校正）。
				const actual = finiteNumber(event.data?.usage?.outputTokens);
				if (actual !== null) {
					const diff = actual - session.stepEstimate;
					if (diff !== 0) {
						if (diff > 0) {
							session.turnOutput += diff;
							session.sessionOutput += diff;
							const last = session.samples.at(-1);
							if (last) last.tokens += diff;
						} else {
							session.turnOutput = Math.max(0, session.turnOutput + diff);
							session.sessionOutput = Math.max(0, session.sessionOutput + diff);
							const last = session.samples.at(-1);
							if (last) last.tokens = Math.max(0, last.tokens + diff);
						}
						if (stepModel !== null) this.addModelTokens(stepModel, stepProvider, diff);
					}
				}
				if (stepModel !== null) session.model = stepModel;
				if (stepProvider !== null) session.provider = stepProvider;
				session.stepEstimate = 0;
				if (session.status === 'streaming') session.status = 'running';
				break;
			}
			case 'request/header': {
				// 尽早锁定模型名（首轮流式期间就能正确归属聚合表）。
				if (session.model === null) {
					const config = event.data?.header?.config;
					if (typeof config?.model === 'string' && config.model !== '') session.model = config.model;
					if (typeof config?.provider === 'string' && config.provider !== '') session.provider = config.provider;
				}
				break;
			}
			case 'tool/call':
				session.status = 'tool';
				break;
			case 'tool/result':
				if (session.status === 'tool') session.status = 'running';
				break;
			case 'llm/retry':
				session.status = 'retrying';
				break;
			case 'llm/retry-started':
				if (session.status === 'retrying') session.status = 'running';
				break;
			case 'step/end':
				session.stepEstimate = 0;
				break;
			case 'turn/end':
				session.status = 'idle';
				session.turnStartedAt = null;
				break;
		}
	}

	/**
	 * 标签解析：先用事件对象（最快），抓不到再**异步**读会话库首行（可靠，且不阻塞 chunk 热路径）。
	 * 尝试次数有上限（labelAttempts ≤ 3），避免抓不到标签的会话在每个事件上重跑探测。
	 */
	resolveLabel(session, id, source) {
		if (session.cwd !== null && session.preset !== null) return;
		if (session.labelAttempts >= 3) return;
		session.labelAttempts += 1;
		const { cwd, preset } = extractLabel(source);
		if (cwd !== null) session.cwd = cwd;
		if (preset !== null) session.preset = preset;
		if (session.cwd !== null && session.preset !== null) return;

		// 宿主对象抓不到 → 异步读会话库首行（只读头部 + 流式解压）。
		let cached = storeLabelCache.get(id);
		if (cached === undefined) {
			cached = { cwd: null, preset: null, pending: false, done: false };
			storeLabelCache.set(id, cached);
		}
		if (cached.cwd !== null) session.cwd = cached.cwd;
		if (cached.preset !== null) session.preset = cached.preset;
		if (cached.done || cached.pending) return; // 每个 sessionId 只读一次磁盘
		cached.pending = true;
		readStoreFirstLine(id).then((line) => {
			cached.pending = false;
			cached.done = true;
			if (typeof line !== 'string' || line === '') return;
			try {
				const meta = JSON.parse(line);
				if (typeof meta.cwd === 'string' && meta.cwd !== '') cached.cwd = meta.cwd;
				if (typeof meta.agentPreset === 'string' && meta.agentPreset !== '') cached.preset = meta.agentPreset;
				if (cached.cwd !== null) session.cwd = cached.cwd;
				if (cached.preset !== null) session.preset = cached.preset;
			} catch { /* 首行不是合法 JSON：保持 null */ }
		}).catch(() => { cached.pending = false; cached.done = true; });
	}

	accept(sessionRecord, event) {
		const id = String(sessionRecord.id);
		let session = this.sessions.get(id);
		if (session === undefined) {
			session = makeSession(id);
			this.sessions.set(id, session);
		}
		this.resolveLabel(session, id, sessionRecord);
		try {
			this.onEvent(session, event);
		} catch (error) {
			this.ctx.logger.warn(error instanceof Error ? error : new Error(String(error)));
		}
	}

	/**
	 * 新版（0.1.5-rc.2+，format v2）实时流通道：loop 每收到一个 model chunk 就广播
	 * `agent/assistant-stream` 帧（start/chunk/end），与 session log 的落账事件互补。
	 * 逐 chunk 估算在这里做；`start` 重置本尝试的估算基线（重试是同 turn/step 的新尝试）。
	 */
	acceptFrame(agent, frame) {
		this.liveFramesSeen = true;
		const id = String(agent.session.id);
		let session = this.sessions.get(id);
		if (session === undefined) {
			session = makeSession(id);
			this.sessions.set(id, session);
		}
		this.resolveLabel(session, id, agent);
		try {
			if (frame.type === 'start') {
				session.lastEventAt = Date.now();
				session.stepEstimate = 0;
				if (session.status === 'idle') session.status = 'running';
			} else if (frame.type === 'chunk') {
				session.lastEventAt = Date.now();
				const chunk = frame.chunk;
				if (chunk !== null && typeof chunk === 'object') {
					let text = '';
					if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') text = chunk.text ?? '';
					else if (chunk.type === 'tool-call-delta') text = chunk.argumentsDelta ?? '';
					const tokens = this.estimate(text);
					if (tokens > 0) {
						session.stepEstimate += tokens;
						this.addTokens(session, tokens, frame.time);
						session.status = 'streaming';
					}
				}
			}
			// 'end' 帧：committed/abandoned，状态交由 turn/step/session 落账事件驱动。
		} catch (error) {
			this.ctx.logger.warn(error instanceof Error ? error : new Error(String(error)));
		}
	}

	tps(session, now) {
		const { windowMs } = this.config;
		trimSamples(session.samples, now - windowMs, MAX_SAMPLES_PER_SESSION);
		if (session.samples.length === 0) return 0;
		let sum = 0;
		for (const sample of session.samples) sum += sample.tokens;
		return (sum / windowMs) * 1000;
	}

	prune(now) {
		for (const [id, session] of this.sessions) {
			if (session.status === 'idle' && now - session.lastEventAt > this.config.idleTtlMs) {
				if (session.untaggedTokens > 0 && session.model !== null) {
					this.addModelTokens(session.model, session.provider, session.untaggedTokens);
				}
				session.untaggedTokens = 0;
				this.evictedOutput += session.sessionOutput;
				this.sessions.delete(id);
				storeLabelCache.delete(id); // 会话淘汰时一并清缓存，避免 Map 无限增长
			}
		}
	}

	/**
	 * 自驱清理：与 HTTP 轮询解耦。没人打开 HUD（或标签页隐藏）时，snapshot() 不会被调用，
	 * 旧实现里 prune 与峰值采样就全停摆——会话不淘汰、样本不裁剪。现在由定时器兜底。
	 */
	housekeep() {
		const now = Date.now();
		this.prune(now);
		for (const session of this.sessions.values()) {
			if (session.status === 'idle') continue;
			const tps = this.tps(session, now);
			if (tps > 0 && session.model !== null) {
				const entry = this.addModelTokens(session.model, session.provider, 0);
				if (tps > entry.peakTps) entry.peakTps = Math.round(tps * 10) / 10;
			}
		}
	}

	snapshot() {
		const now = Date.now();
		this.prune(now);
		const rows = [];
		let globalTps = 0;
		let running = 0;
		let liveOutput = 0;
		for (const session of this.sessions.values()) {
			const tps = this.tps(session, now);
			globalTps += tps;
			if (session.status !== 'idle') running += 1;
			liveOutput += session.sessionOutput;
			// 峰值速度：滚动窗口 tps 的历史最大值，按会话当前模型记账。
			if (tps > 0 && session.model !== null) {
				const entry = this.addModelTokens(session.model, session.provider, 0);
				if (tps > entry.peakTps) entry.peakTps = Math.round(tps * 10) / 10;
			}
			rows.push({
				id: session.id,
				status: session.status,
				tps: Math.round(tps * 10) / 10,
				turnOutput: Math.round(session.turnOutput),
				sessionOutput: Math.round(session.sessionOutput),
				turnMs: session.turnStartedAt === null ? null : Math.max(0, now - session.turnStartedAt),
				lastChunkAgeMs: session.lastChunkAt === null ? null : Math.max(0, now - session.lastChunkAt),
				lastEventAgeMs: Math.max(0, now - session.lastEventAt),
				model: session.model,
				provider: session.provider,
				// 会话标签：工作区短名 + agent 预设，用于一眼看出「这是哪个任务」。
				workspace: shortWorkspace(session.cwd),
				preset: session.preset,
			});
		}
		rows.sort((a, b) => b.tps - a.tps || b.lastEventAgeMs - a.lastEventAgeMs);
		const models = [...this.models.values()]
			.map((entry) => ({
				model: entry.model,
				provider: entry.provider,
				outputTokens: Math.round(entry.outputTokens),
				peakTps: entry.peakTps,
			}))
			.sort((a, b) => b.outputTokens - a.outputTokens)
			.slice(0, 8);
		return {
			serverTime: now,
			windowMs: this.config.windowMs,
			global: {
				tps: Math.round(globalTps * 10) / 10,
				running,
				tracked: rows.length,
				outputTotal: Math.round(liveOutput + this.evictedOutput),
			},
			sessions: rows.slice(0, 20),
			models,
		};
	}

	handle(req, res) {
		if (req.method !== 'GET' && req.method !== 'HEAD') {
			res.writeHead(405, { allow: 'GET, HEAD' });
			res.end();
			return;
		}
		const path = new URL(req.url ?? '/', 'http://localhost').pathname;
		if (path !== this.apiPath && path !== `${this.apiPath}/stats`) {
			sendJson(res, 404, { error: 'Not found' });
			return;
		}
		sendJson(res, 200, req.method === 'HEAD' ? null : this.snapshot());
	}

	start() {
		this.ctx.on('session/event', (session, event) => this.accept(session, event));
		// 0.1.5-rc.2+（format v2）的实时流通道；老宿主上此事件不存在，注册本身无害。
		// { global: true } 与 dsh-api-session-controller 的用法一致，接收全部 agent（含子代理）。
		this.ctx.on('agent/assistant-stream', ({ agent, frame }) => this.acceptFrame(agent, frame), { global: true });
		this.ctx.effect(() => this.ctx.webServer.register({
			kind: 'prefix',
			path: this.apiPath,
			handler: (req, res) => this.handle(req, res),
		}), 'token-hud: read-only stats API');
		// 自驱清理：把 prune / 峰值采样从 HTTP 轮询解耦（否则 HUD 关闭或标签页隐藏时内存只增不减）。
		this.ctx.effect(() => {
			const timer = setInterval(() => {
				try { this.housekeep(); } catch { /* 清理失败不影响主链路 */ }
			}, 10000);
			timer.unref?.(); // 不阻止进程退出
			return () => clearInterval(timer);
		}, 'token-hud: housekeeping');
	}
}

function sendJson(res, status, body) {
	const json = JSON.stringify(body);
	res.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'content-length': Buffer.byteLength(json),
		'cache-control': 'no-store',
		'x-content-type-options': 'nosniff',
	});
	res.end(json);
}

export function apply(ctx, config = {}) {
	new Hud(ctx, {
		apiPath: config.apiPath ?? '/token-hud/v1',
		charsPerToken: config.charsPerToken ?? 4,
		cjkTokensPerChar: config.cjkTokensPerChar ?? 1,
		windowMs: config.windowMs ?? 5000,
		idleTtlMs: config.idleTtlMs ?? 180000,
	}).start();
}

/** 仅供测试使用的内部纯函数导出；不属于插件契约，宿主不会消费。 */
export const __internals = { extractLabel, shortWorkspace, firstLineFromZstd, readStoreFirstLine, trimSamples, storeLabelCache };
