// dsh-advisor — browser half：把复核门禁的旋钮搬进「设置 → 插件 → Advisor」。
//
// 数据通道全部复用 host 半边的三条 localhost 路由，client 不新开协议：
//   GET  /dsh-advisor/config                → { config, defaults, providers, stats }
//   GET  /dsh-advisor/models?provider=<id>  → { models: [{id,name,reasoning?}], error?, effortError? }
//   POST /dsh-advisor/config                → { ok, config, rejected: [...] }
// host 侧是 10s 缓存 + POST 后 invalidateConfig()，所以保存即时生效
// （正在进行的复核用旧配置，下一次复核就用新值）。
//
// 挂载：slot `settings.plugins.tab`。**它的 id 必须等于插件包名**——宿主在
// 「设置 → 插件」页是按插件清单行的 id 用 { only: row.id } 过滤渲染 tab 的，
// 写成别的字符串会落在一个永远不会被渲染的行上（点开空白）。
//
// 回滚：删掉 package.json 的 `dsh.client` 段与 exports["./client"]，或直接删本文件，
// 重启应用即回到纯 host 插件。
window.__ModuleLoader__.load({
	id: "@jipika/dsh-advisor",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const React = require("react");
		const h = React.createElement;

		const API = "/dsh-advisor";
		const STYLE_ID = "dsh-advisor-style";
		const FOLLOW_SESSION = "";

		/**
		 * 内置模式的显示名 fallback。
		 *
		 * ⚠ 为什么插件里要有这份表：官方内置 preset 的中文名**不在宿主 API 里** ——
		 * `agentPresets.remoteExportList()` 只回声明里的 `name`，而 standard / ptc /
		 * minimal / cordis 的声明不带 name（实测 GET /dsh-advisor/presets 只给 id）。
		 * 官方 UI 的名字来自 client 侧 i18n 字典
		 * `packages/client/ui-agent-preset/src/client/locales.ts`
		 * （zh L95-101 / en L50-59），那是另一个包的私有字典，插件取不到。
		 *
		 * 所以这**只是插件内 fallback，不是官方 i18n**：显示优先级 =
		 * 宿主给的 name（如本机 profile 声明的「写作模式」「视频模式」）
		 * > 本表按语言命中 > 裸 id。表里没有的 id（如本机投影里出现过的 `cron`）
		 * 一律原样显示 id —— 不编造名字，界面只说「未识别/不在清单」。
		 *
		 * 语言取宿主自己的信号：官方 LocaleRuntime 会把 `<html lang>` 同步成
		 * `zh-CN` / `en`（packages/client/locale/src/client/index.ts:150-152），
		 * 比 navigator.language 准（应用内切语言时它不变）。
		 */
		const PRESET_I18N = {
			standard: { zh: "标准模式", en: "Standard mode" },
			chat: { zh: "聊天模式", en: "Chat mode" },
			ptc: { zh: "PTC 模式", en: "PTC mode" },
			minimal: { zh: "极简模式", en: "Minimal mode" },
			cordis: { zh: "创造模式", en: "Creator mode" },
		};

		function uiLang() {
			try {
				const lang = String((typeof document !== "undefined" && document.documentElement && document.documentElement.lang) || "");
				if (lang.length === 0) return "zh"; // 读不到 lang（含测试桩）：面板文案本来就全是中文
				return /^zh/i.test(lang) ? "zh" : "en";
			} catch {
				return "zh";
			}
		}

		/** 模式显示名：宿主 name 优先，其次内置 fallback 表，最后裸 id。 */
		function presetLabel(p) {
			const given = typeof p.name === "string" ? p.name.trim() : "";
			if (given.length > 0) return given;
			const mapped = PRESET_I18N[p.id];
			if (mapped !== undefined) return mapped[uiLang()] || mapped.zh;
			return p.id;
		}

		const MODES = [
			{ value: "deny", label: "拒绝（最硬）", hint: "直接 deny，模型必须先复核才能动手" },
			{ value: "ask", label: "询问", hint: "转成 ask，走宿主的审批链" },
			{ value: "off", label: "只观察", hint: "不做任何拦截（工具仍可用）" },
		];

		const CSS = [
			".dsh-ad-root{max-width:760px;font-size:13px;color:var(--dsw-alias-label-primary);padding:4px 12px 24px}",
			".dsh-ad-title{font-size:15px;font-weight:600;margin-bottom:6px}",
			".dsh-ad-lead{font-size:12px;line-height:1.65;color:var(--dsw-alias-label-secondary);margin:0 0 14px}",
			".dsh-ad-card{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:15px 18px;margin-bottom:14px;background:var(--dsw-alias-bg-layer-1)}",
			".dsh-ad-card-title{font-size:13px;line-height:20px;font-weight:600}",
			".dsh-ad-card-desc{font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary);margin:4px 0 12px}",
			".dsh-ad-row{display:flex;align-items:center;justify-content:space-between;gap:18px;padding:7px 0}",
			".dsh-ad-row+.dsh-ad-row{border-top:.5px solid var(--dsw-alias-border-l1)}",
			".dsh-ad-row-main{min-width:0;flex:1 1 auto}",
			".dsh-ad-label{font-size:13px}",
			".dsh-ad-hint{font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary);margin-top:2px}",
			".dsh-ad-input-wrap{display:flex;align-items:center;gap:6px;flex:0 0 auto}",
			".dsh-ad-input{width:120px;padding:5px 8px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:13px;font-variant-numeric:tabular-nums;text-align:right}",
			".dsh-ad-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}",
			".dsh-ad-select{min-width:190px;max-width:290px;padding:5px 8px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:12.5px}",
			".dsh-ad-select:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}",
			".dsh-ad-text{width:100%;padding:6px 8px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:12.5px;font-family:inherit}",
			".dsh-ad-textarea{min-height:64px;resize:vertical;line-height:1.55}",
			".dsh-ad-unit{font-size:12px;color:var(--dsw-alias-label-secondary);min-width:22px}",
			".dsh-ad-toggle{flex:0 0 auto;display:inline-flex;align-items:center;gap:8px;padding:5px 12px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font-size:12.5px;cursor:pointer}",
			'.dsh-ad-toggle[data-on="true"]{border-color:transparent;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground)}',
			".dsh-ad-seg{display:inline-flex;gap:6px;flex:0 0 auto}",
			// 模式 chip：沿用 seg 的胶囊外观，但容器要能换行（模式可能有 6+ 个）。
			".dsh-ad-chips{display:flex;flex-wrap:wrap;gap:6px;flex:0 0 auto;justify-content:flex-end}",
			// 生效模式行专用（.dsh-ad-row--stack）：说明占满整行、chips 换到下一行左对齐。
			// ⚠ 只在这里局部覆盖，不改上一行 .dsh-ad-chips 本体 —— 真机截图里说明被压成
			// 一列两三个字的窄栏，根因是 chips 的 flex:0+flex-end 与父级 space-between
			// 抢横向空间；本体规则留给其它卡片复用，防止连带回归。
			".dsh-ad-row--stack{display:flex;flex-direction:column;align-items:stretch;gap:8px}",
			".dsh-ad-row--stack .dsh-ad-chips{flex:1 1 auto;justify-content:flex-start}",
			".dsh-ad-row--stack .dsh-ad-seg-btn{min-width:96px;justify-content:center;text-align:center}",
			".dsh-ad-seg-btn{padding:5px 11px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer}",
			'.dsh-ad-seg-btn[data-active="true"]{border-color:transparent;background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}',
			".dsh-ad-actions{display:flex;align-items:center;flex-wrap:wrap;gap:12px;margin:16px 0 18px;padding:0 2px}",
			".dsh-ad-btn{padding:7px 16px;min-height:34px;line-height:1.3;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font-size:13px;cursor:pointer}",
			// 通用 hover 必须排除主按钮：否则它的 (0,3,0) 特异度会盖掉主按钮的 (0,2,0) 背景，白字落到浅色底上（浅色主题下按钮"消失"）。
			".dsh-ad-btn:not([data-primary=\"true\"]):hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
			".dsh-ad-btn[data-primary=\"true\"]:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}",
			'.dsh-ad-btn[data-primary="true"]{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-primary-foreground)}',
			".dsh-ad-btn:disabled{opacity:.4;cursor:not-allowed}",
			".dsh-ad-note{font-size:12px;line-height:1.5;margin-left:2px}",
			'.dsh-ad-note[data-kind="ok"]{color:var(--dsw-alias-state-success-primary)}',
			'.dsh-ad-note[data-kind="error"]{color:var(--dsw-alias-state-error-primary)}',
			".dsh-ad-stats{display:flex;flex-wrap:wrap;gap:20px 24px;margin:12px 0 10px}",
			".dsh-ad-stat-num{font-size:18px;line-height:1.25;font-weight:600;font-variant-numeric:tabular-nums}",
			".dsh-ad-stat-label{font-size:11.5px;color:var(--dsw-alias-label-secondary);margin-top:2px}",
			".dsh-ad-list{margin:0;padding:0;list-style:none;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}",
			".dsh-ad-list li{padding:3px 0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".dsh-ad-mono{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}",
			".dsh-ad-row--stack .dsh-ad-select{width:100%;max-width:100%}",
"@media(max-width:640px){.dsh-ad-select{min-width:0;width:100%;max-width:100%}}",
"@media(max-width:640px){.dsh-ad-row{flex-wrap:wrap}}",
			".dsh-ad-empty{font-size:12px;color:var(--dsw-alias-label-secondary);margin:10px 0 0}",
		].join("\n");

		function ensureStyle() {
			if (!document.head) return;
			let style = document.getElementById(STYLE_ID);
			if (style === null) {
				style = document.createElement("style");
				style.id = STYLE_ID;
				document.head.appendChild(style);
			}
			if (style.textContent !== CSS) style.textContent = CSS;
		}

		async function apiGetConfig() {
			const res = await fetch(`${API}/config`, { headers: { accept: "application/json" }, cache: "no-store" });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			return res.json();
		}

		async function apiGetModels(provider) {
			const url = `${API}/models?provider=${encodeURIComponent(provider)}`;
			const res = await fetch(url, { headers: { accept: "application/json" }, cache: "no-store" });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			return res.json();
		}

		async function apiGetPresets() {
			const res = await fetch(`${API}/presets`, { headers: { accept: "application/json" }, cache: "no-store" });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			return res.json();
		}

		async function apiPostConfig(next) {
			const res = await fetch(`${API}/config`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(next),
			});
			const data = await res.json().catch(() => null);
			if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
			return data;
		}

		function num(value, fallback) {
			const n = Number(value);
			return Number.isFinite(n) ? n : fallback;
		}

		function listToText(value) {
			return Array.isArray(value) ? value.join(", ") : String(value ?? "");
		}

		function textToList(text) {
			return String(text ?? "")
				.split(/[,，\s]+/)
				.map((s) => s.trim())
				.filter(Boolean);
		}

		function fmtAge(iso) {
			const t = Date.parse(iso ?? "");
			if (!Number.isFinite(t)) return "";
			const sec = Math.max(0, Math.round((Date.now() - t) / 1000));
			if (sec < 60) return `${sec} 秒前`;
			if (sec < 3600) return `${Math.round(sec / 60)} 分钟前`;
			return `${Math.round(sec / 3600)} 小时前`;
		}

		/** token 数：千分位展示（大数可读），非数字一律回 "—"。 */
		function fmtTok(value) {
			const n = Number(value ?? 0);
			if (!Number.isFinite(n)) return "—";
			return Math.round(n).toLocaleString("en-US");
		}

		/** 单条 recent 的用量后缀：有快照才显示，没有（旧记录/失败放行）就不显示。 */
		function usageSuffix(r) {
			const u = r && r.usage !== null && typeof r.usage === "object" ? r.usage : null;
			if (u === null) return "";
			const has = ["input", "output", "reasoning", "cacheRead"].some((k) => Number(u[k] ?? 0) > 0);
			if (!has) return "";
			return ` · ${fmtTok(u.input)} in / ${fmtTok(u.output)} out`;
		}

		/** 数字字段一行。 */
		function NumberRow(field, draft, setKey) {
			return h(
				"div",
				{ className: "dsh-ad-row", key: field.key },
				h(
					"div",
					{ className: "dsh-ad-row-main" },
					h("div", { className: "dsh-ad-label" }, field.label),
					h("div", { className: "dsh-ad-hint" }, field.hint),
				),
				h(
					"div",
					{ className: "dsh-ad-input-wrap" },
					h("input", {
						className: "dsh-ad-input",
						type: "number",
						inputMode: "numeric",
						min: field.min,
						max: field.max,
						step: field.step,
						value: draft[field.key] ?? "",
						"data-testid": `advisor-${field.key}`,
						onChange: (event) => setKey(field.key, event.target.value),
					}),
					h("span", { className: "dsh-ad-unit" }, field.unit),
				),
			);
		}

		/** 布尔字段一行（胶囊开关）。 */
		function ToggleRow(props) {
			const on = !!props.value;
			return h(
				"div",
				{ className: "dsh-ad-row" },
				h(
					"div",
					{ className: "dsh-ad-row-main" },
					h("div", { className: "dsh-ad-label" }, props.label),
					props.hint ? h("div", { className: "dsh-ad-hint" }, props.hint) : null,
				),
				h(
					"button",
					{
						type: "button",
						role: "switch",
						"aria-checked": on,
						"data-on": String(on),
						"data-testid": `advisor-${props.fieldKey}`,
						className: "dsh-ad-toggle",
						onClick: () => props.onChange(!on),
					},
					on ? "已开启" : "已关闭",
				),
			);
		}

		function AdvisorSettings() {
			const [snap, setSnap] = React.useState(null);
			const [draft, setDraft] = React.useState(null);
			const [note, setNote] = React.useState(null);
			const [busy, setBusy] = React.useState(false);
			/**
			 * 模型清单按 provider 缓存：主路由与备用路由可能来自不同 provider，
			 * 两处都要各自的 efforts 列表，所以不能只留一份「当前 provider」的清单。
			 * provider → { models, note, effortError }
			 *
			 * bag 是「已经拉过哪些 provider」的镜像（普通对象，不参与渲染）：
			 * ⚠ 不要用 modelCache 本身做 effect 依赖 —— 每个响应回来都会重跑 effect、
			 * 触发上一批请求的 cleanup（cancelled=true），于是**并发中的另一路请求被自己的
			 * 状态更新取消掉**，界面永远停在「正在拉取模型清单…」。用 bag 去重，effect 只依赖
			 * 「要哪些 provider」。
			 */
			const [modelCache, setModelCache] = React.useState({});
			const [bag] = React.useState(() => ({ loaded: {} }));
			const [retryNonce, setRetryNonce] = React.useState(0);
			/**
			 * 模式（agent preset）清单。`hostStale` 是真能测出来的：新 host 的
			 * GET /presets 回 { presets } ；旧 host 没有这条路由，会落到兜底分支回
			 * **配置快照**（有 config / stats 但没有 presets）。据此提示「要重启」，
			 * 否则用户在新面板上勾好模式、点了保存（旧 host 静默忽略这个键），
			 * 会以为已经生效 —— 这正是上次那个「档位被静默丢弃」的同一种坑。
			 */
			const [presets, setPresets] = React.useState({ loading: true, list: [], error: "", hostStale: false });


			const load = React.useCallback(async () => {
				try {
					const data = await apiGetConfig();
					setSnap(data);
					// 只在首次（或保存后显式置空）灌入草稿，避免轮询把正在编辑的值冲掉
					setDraft((prev) => (prev === null ? { ...data.config } : prev));
				} catch (error) {
					setNote({ kind: "error", text: `读取配置失败：${error?.message ?? error}` });
				}
			}, []);

			React.useEffect(() => {
				load();
				const timer = setInterval(load, 5000);
				return () => clearInterval(timer);
			}, [load]);

			// 需要拉清单的 provider：主 + 备（去重）。用 join 做稳定依赖键。
			const wantedProviders = draft === null
				? ""
				: [...new Set([draft.provider, draft.backupProvider]
					.map((v) => String(v ?? "").trim())
					.filter((v) => v !== ""))].join("\n");

			React.useEffect(() => {
				const list = wantedProviders === "" ? [] : wantedProviders.split("\n");
				// ⚠ 只依赖 wantedProviders：把 modelCache 也放进依赖里会踩一个真 bug ——
				// 第一个 provider 的响应回来 → modelCache 变 → effect 重跑 → 上一批的
				// cleanup 把 cancelled 置 true → **还在飞的第二个 provider 被自己取消**，
				// 备用那一栏永远停在「正在拉取模型清单…」。
				// 所以「拉过谁」记在 bag（不参与渲染），依赖只有 provider 集合 + 手动重试的 nonce。
				const missing = list.filter((p) => bag.loaded[p] !== true);
				if (missing.length === 0) return undefined;
				for (const provider of missing) {
					bag.loaded[provider] = true;
					setModelCache((prev) => ({
						...prev,
						[provider]: { models: [], note: { kind: "info", text: "正在拉取模型清单…" }, effortError: "", failed: false },
					}));
				}
				for (const provider of missing) {
					const patch = (value) => setModelCache((prev) => ({ ...prev, [provider]: value }));
					// ⚠ 失败时**不要**清 bag.loaded：那会让下一次 effect 重跑又拉一遍（真 React 里
					// 依赖没变不会重跑，但重试入口已经能显式清它 —— 两边都清会变成自动反复重试）。
					const fail = (text) => patch({ models: [], note: { kind: "error", text }, effortError: "", failed: true });
					apiGetModels(provider)
						.then((data) => {
							if (data?.error) { fail(`模型清单拉取失败：${data.error}`); return; }
							patch({
								models: Array.isArray(data?.models) ? data.models : [],
								note: null,
								effortError: typeof data?.effortError === "string" ? data.effortError : "",
								failed: false,
							});
						})
						.catch((error) => fail(`模型清单拉取失败：${error?.message ?? error}`));
				}
				return undefined;
			}, [wantedProviders, retryNonce]);

			const retryModels = (provider) => {
				delete bag.loaded[provider];
				setRetryNonce((n) => n + 1);
			};

			React.useEffect(() => {
				let cancelled = false;
				apiGetPresets()
					.then((data) => {
						if (cancelled) return;
						// 旧 host 没有 /presets，会被兜底成配置快照（有 config 无 presets）→ 判为「代码未重启」。
						if (!Array.isArray(data?.presets)) {
							setPresets({ loading: false, list: [], error: "", hostStale: true });
							return;
						}
						setPresets({
							loading: false,
							list: data.presets,
							error: typeof data.error === "string" ? data.error : "",
							hostStale: false,
						});
					})
					.catch(() => {
						if (!cancelled) setPresets({ loading: false, list: [], error: "模式清单拉取失败（可在下面手填 id）", hostStale: false });
					});
				return () => { cancelled = true; };
			}, []);

			const setKey = React.useCallback((key, value) => {
				setDraft((prev) => ({ ...(prev ?? {}), [key]: value }));
				setNote(null);
			}, []);

			const payloadOf = React.useCallback(
				(d) => ({
					enabled: !!d.enabled,
					mode: d.mode === "ask" || d.mode === "off" ? d.mode : "deny",
					enforceTools: textToList(typeof d.enforceTools === "string" ? d.enforceTools : listToText(d.enforceTools)),
					enforcePresets: Array.isArray(d.enforcePresets)
						? d.enforcePresets.map((s) => String(s ?? "").trim()).filter(Boolean)
						: textToList(typeof d.enforcePresets === "string" ? d.enforcePresets : ""),
					maxPerTurn: num(d.maxPerTurn, 5),
					maxFailures: num(d.maxFailures, 3),
					reviewerTimeoutMs: num(d.reviewerTimeoutMs, 60000),
					failOpen: d.failOpen !== false,
					skipWhenCardSummoned: d.skipWhenCardSummoned !== false,
					// 低风险直通四键（DEFAULTS / sanitizeConfig / sanitizePatch / 这里 四处齐全）
					exemptPaths: textToList(typeof d.exemptPaths === "string" ? d.exemptPaths : listToText(d.exemptPaths)),
					forceReviewPaths: textToList(typeof d.forceReviewPaths === "string" ? d.forceReviewPaths : listToText(d.forceReviewPaths)),
					exemptEditMaxChars: num(d.exemptEditMaxChars, 400),
					forceReviewOverwrite: d.forceReviewOverwrite !== false,
					failOpenCooldownMs: num(d.failOpenCooldownMs, 60000),
					failOpenMaxAllows: num(d.failOpenMaxAllows, 25),
					provider: String(d.provider ?? "").trim(),
					model: String(d.model ?? "").trim(),
					backupProvider: String(d.backupProvider ?? "").trim(),
					backupModel: String(d.backupModel ?? "").trim(),
					backupReasoningEffort: String(d.backupReasoningEffort ?? ""),
					systemPromptExtra: String(d.systemPromptExtra ?? ""),
					reviewerReasoningEffort: String(d.reviewerReasoningEffort ?? ""),
				}),
				[],
			);

			const save = async () => {
				const next = payloadOf(draft ?? {});
				setBusy(true);
				try {
					const data = await apiPostConfig(next);
					setSnap((prev) => ({ ...(prev ?? {}), config: data?.config ?? next }));
					setDraft({ ...(data?.config ?? next) }); // 回填服务端钳制后的真值
					const rejected = Array.isArray(data?.rejected) ? data.rejected : [];
					setNote(
						rejected.length === 0
							? { kind: "ok", text: "已保存，下一次复核即生效（无需重启）" }
							: { kind: "error", text: `已保存，但有键被拒：${rejected.join("；")}` },
					);
				} catch (error) {
					setNote({ kind: "error", text: `保存失败：${error?.message ?? error}` });
				} finally {
					setBusy(false);
				}
			};

			if (snap === null || draft === null) {
				return h(
					"div",
					{ className: "dsh-ad-root" },
					h("div", { className: "dsh-ad-title" }, "审核者（第二模型复核）"),
					h("div", { className: "dsh-ad-lead" }, "正在读取配置…"),
					note ? h("div", { className: "dsh-ad-note", "data-kind": note.kind }, note.text) : null,
				);
			}

			const cfg = snap.config ?? {};
			/**
			 * 宿主的 DEFAULTS 里有没有这个键 = 跑的是不是带「召唤免复核」的新代码。
			 * 旧 host 的 sanitizePatch 遇到不认识的键会**静默忽略**（不报错、rejected 为空），
			 * 面板若不提示，用户会以为「打开开关 → 已保存 → 已生效」，实际什么都没发生。
			 */
			const hostHasCardSkip = Object.prototype.hasOwnProperty.call(snap.defaults ?? {}, "skipWhenCardSummoned");
			/**
			 * 「低风险直通」四键是否已被当前宿主认识。旧 host 的 sanitizePatch 对未知键
			 * **静默忽略**（不报错、rejected 为空）—— 不提示的话，用户会以为「填好了、
			 * 保存了、生效了」，实际什么都没发生。
			 */
			const hostHasLowRisk = Object.prototype.hasOwnProperty.call(snap.defaults ?? {}, "exemptEditMaxChars");
			const providers = Array.isArray(snap.providers) ? snap.providers : [];
			const stats = snap.stats ?? {};
			const recent = Array.isArray(stats.recent) ? stats.recent : [];
			const totals = stats.usageTotals ?? {};
			const cacheText = Number(totals.input ?? 0) > 0
				? Math.round((Number(totals.cacheRead ?? 0) / Number(totals.input)) * 100) + "%"
				: "—";
			const cacheOf = (provider) => modelCache[String(provider ?? "").trim()] ?? { models: [], note: null, effortError: "" };

			/**
			 * 一组「Provider / Model / 思考档位」控件，主路由与备用路由共用同一套渲染。
			 * 档位来自该 provider 的模型清单（按 provider 缓存），所以主备各自选到不同
			 * provider 时，两边的下拉都拿得到自己那边的 efforts。
			 */
			function RouteRows(opts) {
				const provider = String(draft[opts.providerKey] ?? "").trim();
				const model = String(draft[opts.modelKey] ?? "").trim();
				const cached = cacheOf(provider);
				const models = cached.models;
				const picked = models.find((m) => m && m.id === model);
				const offered = picked && picked.reasoning && Array.isArray(picked.reasoning.efforts)
					? picked.reasoning.efforts
					: [];
				const currentEffort = String(draft[opts.effortKey] ?? "");
				const effortOptions = [h("option", { key: "default", value: "" }, opts.effortFollowLabel)];
				for (const e of offered) {
					effortOptions.push(h("option", { key: e.id, value: e.id }, e.name && e.name !== e.id ? e.name + "（" + e.id + "）" : e.id));
				}
				if (currentEffort !== "" && !offered.some((e) => e.id === currentEffort)) {
					effortOptions.push(h("option", { key: "stale-" + currentEffort, value: currentEffort }, currentEffort + "（当前值，未在模型清单里）"));
				}
				const defaultEffort = picked && picked.reasoning ? picked.reasoning.defaultEffort : undefined;
				const effortHint = opts.effortKey === "backupReasoningEffort" && currentEffort === ""
					? "留空 = 沿用主路由的档位。"
					: model === ""
						? "选定具体模型后，这里会列出该模型支持的档位。"
						: picked === undefined
							? "该模型不在当前 provider 清单里（可能手填了 id），档位只保留「跟随 provider 默认」。"
							: offered.length === 0
								? cached.effortError !== ""
									? "思考档位解析失败（不是该模型不支持思考）：" + cached.effortError
									: "该模型未声明思考档位元数据，只能跟随 provider 默认。"
								: "该模型支持 " + offered.length + " 档；provider 默认档：" + (defaultEffort || "由 provider 决定") + "。";

				return [
					h(
						"div",
						{ className: "dsh-ad-row dsh-ad-row--stack", key: opts.providerKey },
						h(
							"div",
							{ className: "dsh-ad-row-main" },
							h("div", { className: "dsh-ad-label" }, "Provider"),
							h("div", { className: "dsh-ad-hint" }, opts.providerHint),
						),
						h(
							"select",
							{
								className: "dsh-ad-select",
								value: provider,
								"data-testid": `advisor-${opts.providerKey}`,
								onChange: (event) => {
									const value = event.target.value;
									setDraft((prev) => ({ ...(prev ?? {}), [opts.providerKey]: value, [opts.modelKey]: "" }));
									setNote(null);
								},
							},
							h("option", { value: "" }, opts.followLabel),
							...providers.map((p) => h("option", { key: p.id, value: p.id }, p.name === p.id ? p.id : `${p.name}（${p.id}）`)),
						),
					),
					h(
						"div",
						{ className: "dsh-ad-row dsh-ad-row--stack", key: opts.modelKey },
						h(
							"div",
							{ className: "dsh-ad-row-main" },
							h("div", { className: "dsh-ad-label" }, "Model"),
							h("div", { className: "dsh-ad-hint" }, provider === "" ? opts.modelEmptyHint : "来自该 provider 的模型清单（拉取失败时可直接手填）。"),
							cached.note
								? h(
										"div",
										{ className: "dsh-ad-hint", "data-kind": cached.note.kind },
										cached.note.text,
										// 拉过但失败的 provider 不会自己重来（bag 只在失败时清掉标记，
										// 靠这里显式重试），给一个入口比让用户改 provider 再改回来强。
										cached.failed === true && provider !== ""
											? h("button", {
													type: "button",
													className: "dsh-ad-btn",
													style: { marginLeft: 8 },
													"data-testid": `advisor-retry-${provider}`,
													onClick: () => retryModels(provider),
												}, "重试")
											: null,
									)
								: null,
						),
						models.length > 0
							? h(
									"select",
									{
										className: "dsh-ad-select",
										value: model,
										"data-testid": `advisor-${opts.modelKey}`,
										onChange: (event) => setKey(opts.modelKey, event.target.value),
									},
									h("option", { value: "" }, opts.followLabel),
									...models.map((m) => h("option", { key: m.id, value: m.id }, m.name === m.id ? m.id : `${m.name}（${m.id}）`)),
								)
							: h("input", {
									className: "dsh-ad-select",
									type: "text",
									placeholder: "模型 id",
									value: model,
									"data-testid": `advisor-${opts.modelKey}-text`,
									onChange: (event) => setKey(opts.modelKey, event.target.value),
								}),
					),
					h(
						"div",
						{ className: "dsh-ad-row dsh-ad-row--stack", key: opts.effortKey },
						h(
							"div",
							{ className: "dsh-ad-row-main" },
							h("div", { className: "dsh-ad-label" }, "思考档位"),
							h("div", { className: "dsh-ad-hint" }, effortHint),
						),
						h(
							"select",
							{
								className: "dsh-ad-select",
								value: currentEffort,
								"data-testid": `advisor-${opts.effortKey}`,
								onChange: (event) => setKey(opts.effortKey, event.target.value),
							},
							...effortOptions,
						),
					),
				];
			}

			const effectiveModel =
				String(cfg.provider ?? "").trim() && String(cfg.model ?? "").trim()
					? `${cfg.provider} / ${cfg.model}`
					: "跟随当前会话的模型路由";
			const effectiveBackup =
				String(cfg.backupProvider ?? "").trim() && String(cfg.backupModel ?? "").trim()
					? `${cfg.backupProvider} / ${cfg.backupModel}`
					: "未设置";

			return h(
				"div",
				{ className: "dsh-ad-root" },
				h("div", { className: "dsh-ad-title" }, "审核者（第二模型复核）"),
				h(
					"div",
					{ className: "dsh-ad-lead" },
					"把「动手前请第二个模型复核」变成硬约束：write / edit / bash 在本回合未复核前会被拒。复核模型留空 = 跟随当前会话；想更严格就指定一个更强的模型。",
				),

				// ── 复核模型（最关心，放最上面）──
				h(
					"div",
					{ className: "dsh-ad-card" },
					h("div", { className: "dsh-ad-card-title" }, "复核模型"),
					h(
						"div",
						{ className: "dsh-ad-card-desc" },
						"复核由这个模型执行；它看得到当前会话的最近对话与你的复核焦点，只给判断、不改文件。",
					),
					...RouteRows({
						providerKey: "provider",
						modelKey: "model",
						effortKey: "reviewerReasoningEffort",
						followLabel: "跟随当前会话（默认）",
						providerHint: "留空 = 跟随当前会话（默认）。",
						modelEmptyHint: "先选一个 Provider，才能在这里挑模型。",
						effortFollowLabel: "跟随 provider 默认（保留思考）",
					}),
					h(
						"div",
						{ className: "dsh-ad-row" },
						h(
							"div",
							{ className: "dsh-ad-row-main" },
							h("div", { className: "dsh-ad-label" }, "当前生效"),
							h("div", { className: "dsh-ad-hint" }, "这是宿主此刻真正在用的复核路由。"),
						),
						h("span", { className: "dsh-ad-mono" }, effectiveModel),
					),
				),

				// ── 备用模型（主路由失败一次后内部自动切换）──
				h(
					"div",
					{ className: "dsh-ad-card" },
					h("div", { className: "dsh-ad-card-title" }, "备用复核模型"),
					h(
						"div",
						{ className: "dsh-ad-card-desc" },
						"主路由**跑不起来**（超时 / 网络 / 路由坏了）时，插件内部自动改用这个模型，不打扰用户、不弹对话框；两个都失败就按下面的 fail-open 放行。",
					),
					...RouteRows({
						providerKey: "backupProvider",
						modelKey: "backupModel",
						effortKey: "backupReasoningEffort",
						followLabel: "不启用备用",
						providerHint: "留空 = 不启用备用（只跑主路由一次）。",
						modelEmptyHint: "留空 = 不启用备用。",
						effortFollowLabel: "沿用主路由档位",
					}),
					h(
						"div",
						{ className: "dsh-ad-row" },
						h(
							"div",
							{ className: "dsh-ad-row-main" },
							h("div", { className: "dsh-ad-label" }, "备用生效"),
							h("div", { className: "dsh-ad-hint" }, "只有主路由失败时才会用到它。"),
						),
						h("span", { className: "dsh-ad-mono" }, effectiveBackup),
					),
				),

				// ── 总开关与模式 ──
				h(
					"div",
					{ className: "dsh-ad-card" },
					h(ToggleRow, {
						fieldKey: "enabled",
						label: "启用复核门禁",
						hint: "关掉后不再拦截任何工具，advisor 工具也退役 —— 下一步起从工具表消失（不是调用时回一句「已停用」）。",
						value: draft.enabled,
						onChange: (v) => setKey("enabled", v),
					}),
					h(ToggleRow, {
						fieldKey: "skipWhenCardSummoned",
						label: "召唤角色卡的会话免复核",
						hint: hostHasCardSkip
							? "本会话正被 dsh-card-summon 召唤（角色扮演中）时自动跳过门禁；解除召唤后立即恢复。读不到召唤状态一律照旧复核。"
							: "⚠ 当前运行的宿主还是旧代码：这个键存不进去。完全重启 DSH 后才会生效（刷新页面不够）。",
						value: draft.skipWhenCardSummoned !== false,
						onChange: (v) => setKey("skipWhenCardSummoned", v),
					}),
					h(
						"div",
						{ className: "dsh-ad-row" },
						h(
							"div",
							{ className: "dsh-ad-row-main" },
							h("div", { className: "dsh-ad-label" }, "门禁模式"),
							h(
								"div",
								{ className: "dsh-ad-hint" },
								(MODES.find((m) => m.value === draft.mode) ?? MODES[0]).hint,
							),
						),
						h(
							"div",
							{ className: "dsh-ad-seg" },
							...MODES.map((m) =>
								h(
									"button",
									{
										key: m.value,
										type: "button",
										className: "dsh-ad-seg-btn",
										"data-active": String((draft.mode ?? "deny") === m.value),
										"data-testid": `advisor-mode-${m.value}`,
										onClick: () => setKey("mode", m.value),
									},
									m.label,
								),
							),
						),
					),
				),

				// ── 覆盖工具 ──
				h(
					"div",
					{ className: "dsh-ad-card" },
					h("div", { className: "dsh-ad-card-title" }, "覆盖工具"),
					h(
						"div",
						{ className: "dsh-ad-card-desc" },
						"这些工具在本回合复核前会被拦。逗号或空格分隔，写工具名（如 write, edit, bash）。只读操作不受影响。",
					),
					h("input", {
						className: "dsh-ad-text",
						type: "text",
						value: listToText(draft.enforceTools),
						"data-testid": "advisor-enforceTools",
						onChange: (event) => setKey("enforceTools", event.target.value),
					}),
				),

				// ── 低风险直通（把「逐笔盖章」改成「按风险判定」）──
				h(
					"div",
					{ className: "dsh-ad-card" },
					h("div", { className: "dsh-ad-card-title" }, "低风险直通"),
					h(
						"div",
						{ className: "dsh-ad-card-desc" },
						"不是每一笔 write / edit 都值得等一轮第二模型（本机一次 20~60 秒）。判定顺序就是这个顺序，别把它理解成「随便勾几个开关」：",
					),
					h(
						"div",
						{ className: "dsh-ad-hint" },
						"① 下方「强制复核」命中 → 复核（最优先，免审路径也盖不过它）；② 覆盖已有文件的整篇 write → 复核；③ 免审路径命中 → 直通；④ edit 改动量 ≤ 阈值 → 直通；⑤ 其余照旧复核。",
					),
					hostHasLowRisk
						? null
						: h(
								"div",
								{ className: "dsh-ad-hint", "data-kind": "error" },
								"⚠ 当前运行的宿主还是旧代码：这四个键存不进去。完全重启 DSH 后才生效（刷新页面不够）。",
							),
					h("div", { className: "dsh-ad-label", style: { marginTop: 12 } }, "免审路径（glob）"),
					h("input", {
						className: "dsh-ad-text",
						type: "text",
						value: listToText(draft.exemptPaths),
						"data-testid": "advisor-exemptPaths",
						onChange: (event) => setKey("exemptPaths", event.target.value),
					}),
					h(
						"div",
						{ className: "dsh-ad-hint" },
						"命中的写入不再复核。逗号或空格分隔，支持 ~ 与 **（如 /tmp/**）。macOS 的 /tmp 是 /private/tmp 的软链接，两条都写才能命中。",
					),
					NumberRow(
						{
							key: "exemptEditMaxChars",
							label: "小改动阈值",
							unit: "字符",
							min: 0,
							max: 100000,
							step: 50,
							hint: "edit 的 old+new 合计 ≤ 此值直接放行（改一个数字、一行注释、修个错字）。0 = 关掉这条。",
						},
						draft,
						setKey,
					),
					h("div", { className: "dsh-ad-label", style: { marginTop: 12 } }, "强制复核路径（glob）"),
					h("input", {
						className: "dsh-ad-text",
						type: "text",
						value: listToText(draft.forceReviewPaths),
						"data-testid": "advisor-forceReviewPaths",
						onChange: (event) => setKey("forceReviewPaths", event.target.value),
					}),
					h(
						"div",
						{ className: "dsh-ad-hint" },
						"默认含 profile / 本地插件 / state、AGENTS.md 与 SKILL.md / skill / hook、凭据与密钥。改坏这些的代价远大于一次复核。",
					),
					h(ToggleRow, {
						fieldKey: "forceReviewOverwrite",
						label: "覆盖已有文件的整篇 write 强制复核",
						hint: cfg.forceReviewOverwrite === false
							? "已关闭：/tmp 下改写同一个探针脚本不会再等复核，但任何已有文件被整篇覆盖也不再有第二双眼睛。"
							: "开着时 /tmp 下「覆盖」已有脚本仍会复核（与免审路径的已知代价）；新建文件不受影响。",
						value: draft.forceReviewOverwrite !== false,
						onChange: (v) => setKey("forceReviewOverwrite", v),
					}),
				),

				// ── 生效模式（按 agent preset 收窄门禁）──
				(function presetsCard() {
					const list = Array.isArray(draft.enforcePresets) ? draft.enforcePresets : [];
					const def = presets.list.find((p) => p.isDefault === true) ?? {};
					const toggle = (id) => {
						setKey("enforcePresets", list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
					};
					/** id → 显示名（清单里的宿主 name > 内置表 > 裸 id + 「未识别」标记）。 */
					const labelOf = (id) => {
						const known = presets.list.find((p) => p.id === id);
						if (known !== undefined) return presetLabel(known);
						const mapped = PRESET_I18N[id];
						if (mapped !== undefined) return mapped[uiLang()] || mapped.zh;
						return `${id}（未识别）`;
					};
					return h(
						"div",
						{ className: "dsh-ad-card" },
						h("div", { className: "dsh-ad-card-title" }, "生效模式"),
						h(
							"div",
							{ className: "dsh-ad-card-desc" },
							// ⚠ 别写「创作·写作模式」把两个模式糊成一个词：官方是两个不同的 preset
							// —— cordis=「创造模式」（做 DSH 插件）、writing=「写作模式」（网文创作）。
							// 这里只举用户实际要关的那个；两个都点名会暗示"要一起关"。
							"默认所有模式都门禁。选「只在指定模式」后，只有勾中的模式会拦 write / edit；其余模式（比如「写作模式」）完全直通，advisor 也不去打模型（省一次调用）。",
						),
						presets.hostStale
							? h(
									"div",
									{ className: "dsh-ad-hint", "data-kind": "error" },
									"⚠ 当前运行的还是旧代码（没有 /presets 路由），这个开关在 host 半边，勾了也不会生效 —— 必须完全重启 DSH 才认。重启后再来勾选。",
								)
							: null,
						presets.loading && !presets.hostStale ? h("div", { className: "dsh-ad-hint" }, "正在读取模式清单…") : null,
						presets.error !== "" && presets.list.length === 0
							? h("div", { className: "dsh-ad-hint", "data-kind": "error" }, presets.error)
							: null,
						h(
							"div",
							{ className: "dsh-ad-row" },
							h(
								"div",
								{ className: "dsh-ad-row-main" },
								h("div", { className: "dsh-ad-label" }, "范围"),
								h(
									"div",
									{ className: "dsh-ad-hint" },
									list.length > 0
										? `已限定 ${list.length} 个模式：${list.map(labelOf).join("、")}`
										: "当前 = 所有模式都门禁（未限定）。",
								),
							),
							h(
								"div",
								{ className: "dsh-ad-seg" },
								h(
									"button",
									{
										type: "button",
										className: "dsh-ad-seg-btn",
										"data-active": String(list.length === 0),
										"data-testid": "advisor-preset-all",
										onClick: () => setKey("enforcePresets", []),
									},
									"所有模式",
								),
								h(
									"button",
									{
										type: "button",
										className: "dsh-ad-seg-btn",
										"data-active": String(list.length > 0),
										"data-testid": "advisor-preset-scoped",
										// 切到限定时**默认全选**，让用户取消不要的。
										// ⚠ 别默认只勾第一个：那等于「只拦那一个、其余全放行」，方向正好相反。
										onClick: () => {
											if (list.length > 0) return;
											setKey("enforcePresets", presets.list.map((p) => p.id));
										},
									},
									"只在指定模式",
								),
							),
						),
						presets.list.length > 0
							? h(
									"div",
									// --stack：说明占满整行、chips 换到下一行（不堆叠就会把说明压成窄栏）
									{ className: "dsh-ad-row dsh-ad-row--stack" },
									h(
										"div",
										{ className: "dsh-ad-row-main" },
										h("div", { className: "dsh-ad-label" }, "勾选模式"),
										// ⚠ 别写反：空数组 = **所有模式都门禁**（DEFAULTS 即此值，也是向后兼容前提）。
										h("div", { className: "dsh-ad-hint" }, "取消全部勾选 = 回到「所有模式都门禁」（不是关掉）；要彻底关掉请用上面的「门禁模式 → 只观察」。"),
										h("div", { className: "dsh-ad-hint" }, "宿主默认模式：", def.id ? `${labelOf(def.id)}（${def.id}）` : "未知"),
										list.length === 0
											? h("div", { className: "dsh-ad-hint", "data-kind": "error" }, "当前一个模式都没勾 = 所有模式都会门禁（含写作模式）。")
											: null,
									),
									h(
										"div",
										{ className: "dsh-ad-chips" },
										...presets.list.map((p) => h(
											"button",
											{
												key: p.id,
												type: "button",
												className: "dsh-ad-seg-btn",
												"data-active": String(list.includes(p.id)),
												"data-testid": `advisor-preset-${p.id}`,
												// hover 仍给 id：中文名好看，但配置值、日志、报错里用的都是 id，
												// 两边要能对上。
												title: `${presetLabel(p)}（${p.id}）`,
												onClick: () => toggle(p.id),
											},
											`${presetLabel(p)}${p.isDefault === true ? " ·默认" : ""}`,
										)),
									),
								)
							: null,
						// 手填行**始终**给：本机实测投影里出现过 `cron` 这类**不在 remoteExportList 清单里**
						// 的 id（历史/已删模式），只有 chip 就没法表达它们。两个控件写同一个数组，
						// 点 chip 会同步进文本框、手填也能补清单外的 id，不互相打架。
						h(
							"div",
							{ className: "dsh-ad-row dsh-ad-row--stack" },
							h(
								"div",
								{ className: "dsh-ad-row-main" },
								h("div", { className: "dsh-ad-label" }, "模式 id（手填）"),
								h(
									"div",
									{ className: "dsh-ad-hint" },
									"逗号或空格分隔，写的是 id 不是中文名；可填上面清单里没有的 id（如 cron）。留空 = 所有模式都门禁。",
								),
								// 把手填的 id 即时翻译成人话：认得的给中文名，认不出的标出来，
								// 免得用户写了个错字还以为生效了。
								list.length > 0
									? h(
											"div",
											{ className: "dsh-ad-hint" },
											"当前生效范围：",
											list.map(labelOf).join("、"),
										)
									: null,
							),
							h("input", {
								className: "dsh-ad-text",
								type: "text",
								value: listToText(list),
								"data-testid": "advisor-enforcePresets",
								onChange: (event) => setKey("enforcePresets", textToList(event.target.value)),
							}),
						),
					);
				})(),

				// ── 额度与超时 ──
				h(
					"div",
					{ className: "dsh-ad-card" },
					h("div", { className: "dsh-ad-card-title" }, "额度与超时"),
					h(
						"div",
						{ className: "dsh-ad-card-desc" },
						"复核一次即覆盖本回合后续所有步骤；复核跑不起来时由下面的 fail-open 决定放不放行。",
					),
					NumberRow(
						{
							key: "maxPerTurn",
							label: "每回合复核上限",
							unit: "次",
							min: 1,
							max: 50,
							step: 1,
							hint: "同一回合内最多复核几次（提示用，不会因此拦截）。",
						},
						draft,
						setKey,
					),
					NumberRow(
						{
							key: "maxFailures",
							label: "失败逃生口",
							unit: "次",
							min: 1,
							max: 20,
							step: 1,
							hint: "复核连续失败到这个次数后放行。关掉 fail-open 时这是唯一的不死锁出口。",
						},
						draft,
						setKey,
					),
					NumberRow(
						{
							key: "reviewerTimeoutMs",
							label: "复核超时",
							unit: "ms",
							min: 1000,
							max: 300000,
							step: 1000,
							hint: "单个模型的硬超时。⚠ 配了备用时最坏耗时 = 2 × 该值（主超时后才试备）。",
						},
						draft,
						setKey,
					),
				),

				// ── 失败放行（fail-open）──
				h(
					"div",
					{ className: "dsh-ad-card" },
					h("div", { className: "dsh-ad-card-title" }, "复核失败时放行（fail-open）"),
					h(
						"div",
						{ className: "dsh-ad-card-desc" },
						"只针对「复核跑不起来」：超时 / 网络故障 / 路由不存在 / 模型报错。",
					),
					h(
						"div",
						{ className: "dsh-ad-card-desc" },
						"⚠ 只放行「复核跑不起来」。模型确实回了话、但没给出可解析裁决（格式异常 / 无法判断）= 语义失败，" +
						"那**不放行也不换备用**（否则「模型想拒绝」会被降级成静默放行），会一直拦到连续失败达「失败逃生口」次数（maxFailures）才放开。",
					),
					h(ToggleRow, {
						fieldKey: "failOpen",
						label: "失败就放行",
						hint: "开启：复核跑不起来（超时/网络/路由坏了）时不阻塞任务（推荐）。关闭：一直拦，直到连续失败达上面的逃生口次数。",
						value: draft.failOpen !== false,
						onChange: (v) => setKey("failOpen", v),
					}),
					NumberRow(
						{
							key: "failOpenCooldownMs",
							label: "放行冷却窗",
							unit: "ms",
							min: 0,
							max: 600000,
							step: 1000,
							hint: "失败后这段时间内直接放行（不必每次写都再等一轮超时）；窗口过后自动恢复复核。填 0 = 只放行紧接着的那一个动作。默认 60000。",
						},
						draft,
						setKey,
					),
					NumberRow(
						{
							key: "failOpenMaxAllows",
							label: "窗内放行上限",
							unit: "笔",
							min: 0,
							max: 1000,
							step: 1,
							hint: "一个窗口内最多让过几笔被拦工具，用完就恢复复核（避免一次故障把 60 秒内的全部写权限交出去）。填 0 = 不设上限，纯看时钟。默认 25。",
						},
						draft,
						setKey,
					),
				),

				// ── 附加复核要求 ──
				h(
					"div",
					{ className: "dsh-ad-card" },
					h("div", { className: "dsh-ad-card-title" }, "附加复核要求"),
					h("div", { className: "dsh-ad-card-desc" }, "追加到复核者的系统提示里，用来强调你最在意的检查点。"),
					h("textarea", {
						className: "dsh-ad-text dsh-ad-textarea",
						placeholder: "例如：尤其检查是否破坏了超时路径；或者：凡是删文件/改配置都必须先问清楚",
						value: String(draft.systemPromptExtra ?? ""),
						"data-testid": "advisor-systemPromptExtra",
						onChange: (event) => setKey("systemPromptExtra", event.target.value),
					}),
				),

				// ── 保存 ──
				h(
					"div",
					{ className: "dsh-ad-actions" },
					h(
						"button",
						{
							type: "button",
							className: "dsh-ad-btn",
							"data-primary": "true",
							"data-testid": "advisor-save",
							disabled: busy,
							onClick: () => save(),
						},
						busy ? "保存中…" : "保存",
					),
					h(
						"button",
						{
							type: "button",
							className: "dsh-ad-btn",
							disabled: busy,
							onClick: () => {
								setDraft({ ...(snap.config ?? {}) });
								setNote(null);
							},
						},
						"撤销改动",
					),
					note ? h("span", { className: "dsh-ad-note", "data-kind": note.kind }, note.text) : null,
				),

				// ── Token 消耗 ──
			(function tokenCard() {
				const calls = Number(totals.calls ?? 0);
				const input = Number(totals.input ?? 0);
				const output = Number(totals.output ?? 0);
				const reasoning = Number(totals.reasoning ?? 0);
				const cacheRead = Number(totals.cacheRead ?? 0);
				const cacheWrite = Number(totals.cacheWrite ?? 0);
				const last = snap.stats && snap.stats.lastUsage !== null && typeof snap.stats.lastUsage === "object"
					? snap.stats.lastUsage
					: null;
				const avgIn = calls > 0 ? Math.round(input / calls).toLocaleString("en-US") : "—";
				const avgOut = calls > 0 ? Math.round(output / calls).toLocaleString("en-US") : "—";
				return h(
					"div",
					{ className: "dsh-ad-card" },
					h("div", { className: "dsh-ad-card-title" }, "Token 消耗"),
					h(
						"div",
						{ className: "dsh-ad-card-desc" },
						"复核模型每次调用的真实用量（来自模型返回的 usage 事件，只记数字不存正文；累计与「运行状态」一样只在宿主内存里，重启后清零）。",
					),
					calls === 0
						? h("div", { className: "dsh-ad-empty" }, "宿主启动以来还没有产生复核调用。")
						: [
							h(
								"div",
								{ className: "dsh-ad-stats", key: "totals" },
								h(
									"div",
									null,
									h("div", { className: "dsh-ad-stat-num" }, fmtTok(input)),
									h("div", { className: "dsh-ad-stat-label" }, "累计输入"),
								),
								h(
									"div",
									null,
									h("div", { className: "dsh-ad-stat-num" }, fmtTok(output)),
									h("div", { className: "dsh-ad-stat-label" }, "累计输出"),
								),
								h(
									"div",
									null,
									h("div", { className: "dsh-ad-stat-num" }, fmtTok(reasoning)),
									h("div", { className: "dsh-ad-stat-label" }, "累计推理"),
								),
								h(
									"div",
									null,
									h("div", { className: "dsh-ad-stat-num" }, fmtTok(cacheRead)),
									h("div", { className: "dsh-ad-stat-label" }, "缓存命中读"),
								),
								h(
									"div",
									null,
									h("div", { className: "dsh-ad-stat-num" }, fmtTok(cacheWrite)),
									h("div", { className: "dsh-ad-stat-label" }, "缓存写入"),
								),
								h(
									"div",
									null,
									h("div", { className: "dsh-ad-stat-num" }, String(calls)),
									h("div", { className: "dsh-ad-stat-label" }, "累计调用（次）"),
								),
							),
							h(
								"div",
								{ className: "dsh-ad-hint", key: "avg" },
								`平均每次：输入 ${avgIn} / 输出 ${avgOut}；缓存命中 ${cacheText}（命中读 ÷ 输入）。`,
							),
							last !== null && Number(last.input ?? 0) > 0
								? h(
									"div",
									{ className: "dsh-ad-hint", style: { marginTop: 6 }, key: "last" },
									`最近一次（${fmtAge(last.at)}）：输入 ${fmtTok(last.input)} / 输出 ${fmtTok(last.output)} / 推理 ${fmtTok(last.reasoning)} / 缓存读 ${fmtTok(last.cacheRead)}。`,
								)
								: null,
						],
				);
			})(),

			// ── 运行状态 ──
				h(
					"div",
					{ className: "dsh-ad-card", style: { marginTop: 14 } },
					h("div", { className: "dsh-ad-card-title" }, "运行状态"),
					h(
						"div",
						{ className: "dsh-ad-stats", style: { marginTop: 10 } },
						h(
							"div",
							null,
							h("div", { className: "dsh-ad-stat-num" }, String(stats.reviewed ?? 0)),
							h("div", { className: "dsh-ad-stat-label" }, "已复核"),
						),
						h(
							"div",
							null,
							h("div", { className: "dsh-ad-stat-num" }, String(stats.denied ?? 0)),
							h("div", { className: "dsh-ad-stat-label" }, "被门禁拦下"),
						),
						h(
							"div",
							null,
							h("div", { className: "dsh-ad-stat-num" }, String(stats.failures ?? 0)),
							h("div", { className: "dsh-ad-stat-label" }, "复核失败"),
						),
						h(
							"div",
							null,
							h("div", { className: "dsh-ad-stat-num" }, cacheText),
							h("div", { className: "dsh-ad-stat-label" }, "缓存命中 / 输入"),
						),
						h(
							"div",
							null,
							h("div", { className: "dsh-ad-stat-num" }, String(stats.formatErrors ?? 0)),
							h("div", { className: "dsh-ad-stat-label" }, "无有效裁决"),
						),
						h(
							"div",
							null,
							h("div", { className: "dsh-ad-stat-num" }, String(stats.softAllows ?? 0)),
							h("div", { className: "dsh-ad-stat-label" }, "警告放行"),
						),
						h(
							"div",
							null,
							h("div", { className: "dsh-ad-stat-num" }, String(stats.fallbacks ?? 0)),
							h("div", { className: "dsh-ad-stat-label" }, "切到备用"),
						),
						h(
							"div",
							null,
							h("div", { className: "dsh-ad-stat-num" }, String(stats.failOpens ?? 0)),
							h("div", { className: "dsh-ad-stat-label" }, "失败放行"),
						),
						h(
							"div",
							null,
							h("div", { className: "dsh-ad-stat-num" }, String(stats.cooldownAllows ?? 0)),
							h("div", { className: "dsh-ad-stat-label" }, "窗内让过（笔）"),
						),
						h(
							"div",
							null,
							h("div", { className: "dsh-ad-stat-num" }, String(stats.cardSummonSkips ?? 0)),
							h("div", { className: "dsh-ad-stat-label" }, "召唤免复核（笔）"),
						),
						h(
							"div",
							null,
							h("div", { className: "dsh-ad-stat-num" }, String(stats.lowRiskSkips ?? 0)),
							h("div", { className: "dsh-ad-stat-label" }, "低风险免审（笔）"),
						),
						h(
							"div",
							null,
							h("div", {
								className: "dsh-ad-stat-num",
								// 限定了模式却读不到会话模式 = 门禁在这些会话里是失效的，
								// 非 0 要显眼，否则用户以为「已经限好了」而实际某处根本不审。
								style: Number(stats.presetUnknownSkips ?? 0) > 0 ? { color: "#c98a1e" } : undefined,
							}, String(stats.presetUnknownSkips ?? 0)),
							h("div", { className: "dsh-ad-stat-label" }, "未知模式跳过"),
						),
						h(
							"div",
							null,
							h("div", {
								className: "dsh-ad-stat-num",
								// gateErrors 正常恒为 0；非 0 = 插件自己有 bug，标红提示。
								style: Number(stats.gateErrors ?? 0) > 0 ? { color: "#d0453c" } : undefined,
							}, String(stats.gateErrors ?? 0)),
							h("div", { className: "dsh-ad-stat-label" }, "门禁内部错误"),
						),
					),
					recent.length === 0
						? h("div", { className: "dsh-ad-empty" }, "宿主启动以来还没有复核记录（计数在重启后清零）。")
						: h(
								"ul",
								{ className: "dsh-ad-list" },
								recent.slice(-3).reverse().map((r, i) =>
									h(
										"li",
										{ key: `r-${i}` },
										h("span", { className: "dsh-ad-mono" }, String(r.verdict ?? "?")),
										// 切到备用 / 因失败放行都要在这里看得见 —— 切换对用户是静默的，
										// 但对配置者必须可查，否则「到底在用哪个模型」无法核对。
										r.via === "backup" ? " · 由备用完成" : "",
										r.infra === true ? " · 失败放行" : "",
										Array.isArray(r.routes) && r.routes.length > 1 ? ` · 试过 ${r.routes.length} 个路由` : "",
										usageSuffix(r),
										` · ${fmtAge(r.at)}${r.focus ? ` · ${String(r.focus).slice(0, 80)}` : ""}`,
									),
								),
							),
				),
			);
		}

		/** Browser half entry：把面板挂到「设置 → 插件」里本插件那一行的 tab 上。 */
		function apply(ctx) {
			ensureStyle();
			ctx.slots.inject("plugins.tab", () =>
				ctx.slots.register(
					{
						name: "plugins.tab",
						id: "@jipika/dsh-advisor",
						order: 12,
						label: () => "审核者",
					},
					AdvisorSettings,
				),
			);
		}

		exports.name = "dsh-advisor";
		exports.inject = ["slots"];
		exports.apply = apply;
		exports.__internal = { AdvisorSettings, payloadOfNone: null };
		return module.exports;
	},
});
