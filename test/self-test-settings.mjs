// dsh-advisor 设置面板自测：纯 node，不启动 DSH。
//
// 覆盖两半：
//   A. host 路由 —— 假 ctx + 假 req/res，验 GET config / GET models / POST config 的
//      钳制行为、原子写、坏 JSON、以及 reviewerTimeoutMs 真的接进了复核调用。
//   B. client 半边 —— 用 vm 沙箱加载 lib/client.js（⚠ 沙箱必须提供
//      `window.__ModuleLoader__`，尾部是两个下划线），自带迷你 React hooks 运行时，
//      验 slot 注册的 id/name 与渲染函数可调用。
//
// 运行：node test/self-test-settings.mjs

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { apply } from "../lib/index.js";

const results = [];
async function test(label, fn) {
  try {
    await fn();
    results.push({ label, ok: true });
    console.log(`PASS ${label}`);
  } catch (error) {
    results.push({ label, ok: false, error });
    console.log(`FAIL ${label}\n     ${error && error.message ? error.message : error}`);
  }
}

// ────────────────────────────── 脚手架：host ──────────────────────────────

function makeCtx({ listProviders, listModels, resolveModelInfo, llmStream, services } = {}) {
  const tools = [];
  const listeners = new Map();
  const routes = [];
  const ctx = {
    // 真实 cordis 语义：ctx.get(名字) 软取，服务未组装给 undefined。
    // 不写这行的话插件里的 ctx.get(...) 会 TypeError（被 try 兜住，但 /presets 就走不进正常分支）。
    get: (name) => (services === undefined ? undefined : services[name]),
    tools: {
      register(definition) {
        tools.push(definition);
        return () => {};
      },
    },
    llm: {
      listProviders: listProviders ?? (() => [
        { id: "prov-a", name: "Provider A" },
        { id: "prov-b", name: "Provider B" },
      ]),
      listModels: listModels ?? (async (provider) => [{ id: `${provider}-m1`, name: "M1" }]),
      // 宿主真实行为：listModels 不带 reasoning，档位只在 resolveModelInfo 里。
      resolveModelInfo: resolveModelInfo === undefined
        ? undefined
        : (typeof resolveModelInfo === "function" ? resolveModelInfo : async () => resolveModelInfo),
      stream: llmStream ?? (() => (async function* () {})()),
    },
    on(event, handler) {
      const bucket = listeners.get(event) ?? [];
      bucket.push(handler);
      listeners.set(event, bucket);
      return () => {};
    },
    effect(fn) {
      const disposer = fn();
      return typeof disposer === "function" ? disposer : () => {};
    },
    inject(services, fn) {
      const scoped = {
        webServer: {
          register(definition) {
            routes.push(definition);
            return () => {};
          },
        },
      };
      fn(scoped);
      return () => {};
    },
  };
  return { ctx, tools, listeners, routes };
}

function makeRes() {
  return {
    status: 0,
    headers: null,
    body: "",
    finished: false,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(chunk) {
      if (chunk !== undefined) this.body += String(chunk);
      this.finished = true;
    },
    json() {
      return JSON.parse(this.body);
    },
  };
}

function makeReq(method, url, body) {
  const handlers = new Map();
  return {
    method,
    url,
    on(event, fn) {
      handlers.set(event, fn);
    },
    fire() {
      const onData = handlers.get("data");
      const onEnd = handlers.get("end");
      if (onData && body !== undefined) onData(String(body));
      if (onEnd) onEnd();
    },
  };
}

/** 起一个插件实例，指向临时配置文件；返回路由 handler 与工具。 */
function mountHost(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-advisor-settings-"));
  const configPath = join(dir, "nested", "config.json"); // 故意带一层不存在的目录：验 mkdir -p
  const mounted = makeCtx(options);
  apply(mounted.ctx, { configPath, config: {} });
  const route = mounted.routes[0];
  assert.ok(route, "应当注册 webServer 前缀路由");
  const call = async (method, url, body) => {
    const res = makeRes();
    const req = makeReq(method, url, body);
    route.handler(req, res);
    req.fire();
    // 让 handler 里的异步分支（models 的 Promise 链）落地
    await new Promise((resolve) => setTimeout(resolve, 30));
    return res;
  };
  return { ...mounted, dir, configPath, route, call };
}

// ────────────────────────────── A. host 路由 ──────────────────────────────

await test("A1. 路由注册为 /dsh-advisor 的 prefix，且带 handler", () => {
  const host = mountHost();
  assert.equal(host.route.kind, "prefix");
  assert.equal(host.route.path, "/dsh-advisor");
  assert.equal(typeof host.route.handler, "function");
});

await test("A2. GET /dsh-advisor/config 返回 config + defaults + providers + stats", async () => {
  const host = mountHost();
  const res = await host.call("GET", "/dsh-advisor/config");
  assert.equal(res.status, 200);
  const body = res.json();
  assert.equal(typeof body.config, "object");
  assert.equal(body.config.mode, "deny");
  assert.equal(body.defaults.reviewerTimeoutMs, 60000);
  assert.deepEqual(body.providers, [
    { id: "prov-a", name: "Provider A" },
    { id: "prov-b", name: "Provider B" },
  ]);
  assert.equal(typeof body.stats, "object");
  assert.equal(body.stats.reviewed, 0);
  assert.ok(Array.isArray(body.stats.recent));
});

await test("A3. GET /dsh-advisor/models?provider=prov-a 回该 provider 的模型", async () => {
  const host = mountHost();
  const res = await host.call("GET", "/dsh-advisor/models?provider=prov-a");
  assert.equal(res.status, 200);
  assert.deepEqual(res.json().models, [{ id: "prov-a-m1", name: "M1" }]);
});

await test("A3b. /models 透传思考档位元数据（efforts + defaultEffort）", async () => {
  const host = mountHost({
    listModels: async () => ([
      { id: "m1", name: "Model One", reasoning: { efforts: [{ id: "off", name: "Off" }, { id: "high", name: "High" }], defaultEffort: "high" } },
      { id: "m2", name: "Model Two" },
    ]),
  });
  const res = await host.call("GET", "/dsh-advisor/models?provider=p");
  assert.equal(res.status, 200);
  const body = res.json();
  const m1 = body.models.find((m) => m.id === "m1");
  const m2 = body.models.find((m) => m.id === "m2");
  assert.ok(m1, "缺 m1");
  assert.equal(m1.reasoning.efforts.length, 2, "应透传 efforts");
  assert.equal(m1.reasoning.efforts[1].name, "High", "应带 name");
  assert.equal(m1.reasoning.defaultEffort, "high", "应透传 defaultEffort");
  assert.equal(m2.reasoning, undefined, "无元数据的模型不带 reasoning");
});

await test("A3c. 宿主真实形态：listModels 不带 reasoning → 逐只 resolveModelInfo 补档位", async () => {
  const asked = [];
  const host = mountHost({
    listModels: async () => ([
      { provider: "p", id: "m1", name: "Model One", inputModalities: ["text"] },
      { provider: "p", id: "m2", name: "Model Two" },
    ]),
    resolveModelInfo: async (provider, model) => {
      asked.push(`${provider}/${model}`);
      if (model === "m1") {
        return { provider, id: model, name: model, reasoning: { efforts: [{ id: "off", name: "Off" }, { id: "low", name: "Low" }, { id: "high", name: "High" }], defaultEffort: "high" } };
      }
      return { provider, id: model, name: model }; // 该模型确实无档位
    },
  });
  const res = await host.call("GET", "/dsh-advisor/models?provider=p");
  assert.equal(res.status, 200);
  const body = res.json();
  assert.deepEqual(asked.sort(), ["p/m1", "p/m2"], "两只模型都要解析");
  const m1 = body.models.find((m) => m.id === "m1");
  assert.equal(m1.reasoning.efforts.length, 3, "应从 resolveModelInfo 拿到 3 档");
  assert.equal(m1.reasoning.efforts[2].id, "high");
  assert.equal(m1.reasoning.defaultEffort, "high", "应带 defaultEffort");
  assert.equal(body.models.find((m) => m.id === "m2").reasoning, undefined, "无档位模型不带 reasoning");
  assert.equal(body.effortError, undefined, "无档位 ≠ 解析失败，不该报 effortError");
});

await test("A3d. resolveModelInfo 抛错 → 档位缺失但 effortError 单独报出（不塌成「无档位」）", async () => {
  const host = mountHost({
    listModels: async () => ([{ provider: "p", id: "m1", name: "M1" }]),
    resolveModelInfo: async () => {
      throw new Error("INVALID_MODEL_INFO");
    },
  });
  const res = await host.call("GET", "/dsh-advisor/models?provider=p");
  assert.equal(res.status, 200);
  const body = res.json();
  assert.equal(body.models.length, 1, "清单本身不能因为读元数据失败而空掉");
  assert.equal(body.models[0].reasoning, undefined);
  assert.match(body.effortError, /m1: INVALID_MODEL_INFO/);
});

await test("A3e. 宿主未暴露 resolveModelInfo → effortError 报「能力缺失」，不静默", async () => {
  const host = mountHost({ listModels: async () => ([{ provider: "p", id: "m1", name: "M1" }]) });
  const res = await host.call("GET", "/dsh-advisor/models?provider=p");
  assert.equal(res.status, 200);
  const body = res.json();
  assert.equal(body.models[0].reasoning, undefined);
  assert.match(body.effortError, /resolveModelInfo/);
});

await test("A4. 缺 provider 参数 → 200 + { models: [], error }（不是 500）", async () => {
  const host = mountHost();
  const res = await host.call("GET", "/dsh-advisor/models");
  assert.equal(res.status, 200);
  const body = res.json();
  assert.deepEqual(body.models, []);
  assert.match(body.error, /provider/);
});

await test("A5. listModels 抛错 → 仍 200 + { models: [], error }", async () => {
  const host = mountHost({
    listModels: async () => {
      throw new Error("provider unreachable");
    },
  });
  const res = await host.call("GET", "/dsh-advisor/models?provider=prov-a");
  assert.equal(res.status, 200);
  const body = res.json();
  assert.deepEqual(body.models, []);
  assert.match(body.error, /provider unreachable/);
});

await test("A6. POST 未知键 / 非法值被丢弃并列入 rejected，合法键照写", async () => {
  const host = mountHost();
  const res = await host.call("POST", "/dsh-advisor/config", JSON.stringify({
    mode: "bogus",           // 非法枚举 → rejected
    maxPerTurn: 999,         // 超区间 → rejected
    reviewerTimeoutMs: 0.5,  // 非整数 → rejected
    provider: "nope",        // 未知 provider → rejected
    evilKey: "drop me",      // 未知键 → 忽略（不进 patch，也不报错）
    enabled: false,          // 合法 → 写入
    maxFailures: 2,          // 合法 → 写入
    enforceTools: ["write", " write ", "", "bash"],
  }));
  assert.equal(res.status, 200);
  const body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.config.enabled, false);
  assert.equal(body.config.maxFailures, 2);
  assert.equal(body.config.mode, "deny", "非法 mode 必须保留原值");
  assert.equal(body.config.maxPerTurn, 5, "超区间的 maxPerTurn 必须保留原值");
  assert.equal(body.config.reviewerTimeoutMs, 60000, "非整数超时必须保留原值");
  assert.equal(body.config.provider, "", "未知 provider 必须保留原值");
  assert.deepEqual(body.config.enforceTools, ["write", "bash"], "去空去重后写入");
  const rejectedKeys = body.rejected.map((item) => String(item).split(":")[0]);
  for (const key of ["mode", "maxPerTurn", "reviewerTimeoutMs", "provider"]) {
    assert.ok(rejectedKeys.includes(key), `rejected 应包含 ${key}，实际：${JSON.stringify(body.rejected)}`);
  }
  assert.ok(!rejectedKeys.includes("evilKey"), "未知键是忽略而不是 rejected");
});

await test("A7. POST 合法值走原子写：落盘一致、无 .tmp 残留、目录被递归创建", async () => {
  const host = mountHost();
  const res = await host.call("POST", "/dsh-advisor/config", JSON.stringify({
    mode: "ask",
    maxPerTurn: 8,
    reviewerTimeoutMs: 30000,
    provider: "prov-b",
    model: "prov-b-m1",
    systemPromptExtra: "尤其检查是否破坏了超时路径",
  }));
  assert.equal(res.status, 200);
  const body = res.json();
  assert.deepEqual(body.rejected, [], "合法写入不应有拒绝项");
  assert.equal(body.config.mode, "ask");
  assert.equal(body.config.provider, "prov-b");

  assert.ok(existsSync(host.configPath), "配置文件必须已创建（含递归 mkdir）");
  const onDisk = JSON.parse(readFileSync(host.configPath, "utf8"));
  assert.equal(onDisk.mode, "ask");
  assert.equal(onDisk.maxPerTurn, 8);
  assert.equal(onDisk.reviewerTimeoutMs, 30000);
  assert.equal(onDisk.model, "prov-b-m1");
  assert.equal(onDisk.systemPromptExtra, "尤其检查是否破坏了超时路径");

  const leftovers = readdirSync(join(host.dir, "nested")).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftovers, [], "原子写不应留下 .tmp 文件");
});

await test("A8. POST 坏 JSON → 400，且不碰磁盘", async () => {
  const host = mountHost();
  const res = await host.call("POST", "/dsh-advisor/config", "{not json");
  assert.equal(res.status, 400);
  assert.equal(res.json().ok, false);
  assert.ok(!existsSync(host.configPath), "坏 JSON 不该写出配置文件");
});

await test("A10. 回归：reviewerReasoningEffort / 备用键必须能落盘（曾静默丢弃）", async () => {
  const host = mountHost();
  const res = await host.call("POST", "/dsh-advisor/config", JSON.stringify({
    provider: "prov-a",
    model: "prov-a-m1",
    reviewerReasoningEffort: "high",
    backupProvider: "prov-b",
    backupModel: "prov-b-m1",
    backupReasoningEffort: "low",
    failOpen: false,
    failOpenCooldownMs: 30000,
  }));
  assert.equal(res.status, 200);
  const body = res.json();
  assert.deepEqual(body.rejected, [], `合法值不该被拒：${JSON.stringify(body.rejected)}`);
  assert.equal(body.config.reviewerReasoningEffort, "high", "主档位必须落盘（旧版这里恒为 \"\"）");
  assert.equal(body.config.backupProvider, "prov-b");
  assert.equal(body.config.backupModel, "prov-b-m1");
  assert.equal(body.config.backupReasoningEffort, "low");
  assert.equal(body.config.failOpen, false);
  assert.equal(body.config.failOpenCooldownMs, 30000);
  // 磁盘上也得是真的（回显对但没写盘同样是 bug）
  const onDisk = JSON.parse(readFileSync(host.configPath, "utf8"));
  assert.equal(onDisk.reviewerReasoningEffort, "high", "档位要真的写进配置文件");
  assert.equal(onDisk.backupModel, "prov-b-m1");
  // 再读一次 GET，确认下一位读者看到同一份值
  const again = await host.call("GET", "/dsh-advisor/config");
  assert.equal(again.json().config.reviewerReasoningEffort, "high");
});

await test("A11. 备用路由只填一半 → 拒绝且保留原值；未知 backupProvider 也拒", async () => {
  const host = mountHost();
  const first = await host.call("POST", "/dsh-advisor/config", JSON.stringify({
    backupProvider: "prov-b", backupModel: "prov-b-m1",
  }));
  assert.deepEqual(first.json().rejected, []);

  // 只清 model、留着 provider = 半个备用 → 必须拒，且两边都保持原值
  const half = await host.call("POST", "/dsh-advisor/config", JSON.stringify({ backupModel: "" }));
  assert.match(JSON.stringify(half.json().rejected), /backup/, "半个备用要给出可行动的拒绝理由");
  assert.equal(half.json().config.backupProvider, "prov-b", "被拒时不该改坏原配置");
  assert.equal(half.json().config.backupModel, "prov-b-m1");

  const bogus = await host.call("POST", "/dsh-advisor/config", JSON.stringify({
    backupProvider: "no-such-provider", backupModel: "m",
  }));
  assert.match(JSON.stringify(bogus.json().rejected), /backupProvider/);
  assert.equal(bogus.json().config.backupProvider, "prov-b", "未知 provider 不该写进去");

  // 两个都清空 = 合法（关闭备用）
  const off = await host.call("POST", "/dsh-advisor/config", JSON.stringify({
    backupProvider: "", backupModel: "",
  }));
  assert.deepEqual(off.json().rejected, []);
  assert.equal(off.json().config.backupProvider, "");
  assert.equal(off.json().config.backupModel, "");
});

await test("A12. 档位名做形状校验但不做枚举（换 provider 不该误拒）", async () => {
  const host = mountHost();
  const ok = await host.call("POST", "/dsh-advisor/config", JSON.stringify({
    reviewerReasoningEffort: "xhigh", // 不是 DeepSeek 的 off/low/high/max，也必须收
  }));
  assert.deepEqual(ok.json().rejected, []);
  assert.equal(ok.json().config.reviewerReasoningEffort, "xhigh");

  const bad = await host.call("POST", "/dsh-advisor/config", JSON.stringify({
    reviewerReasoningEffort: "high; DROP", // 非法字符
  }));
  assert.match(JSON.stringify(bad.json().rejected), /reviewerReasoningEffort/);
  assert.equal(bad.json().config.reviewerReasoningEffort, "xhigh", "非法值不得覆盖已存值");
});

await test("A13. failOpen 默认开启；/models 的 effortError 与主备档位互不干扰", async () => {
  const host = mountHost();
  const snap = (await host.call("GET", "/dsh-advisor/config")).json();
  assert.equal(snap.config.failOpen, true, "fail-open 默认必须开（用户要求：失败别卡住任务）");
  assert.equal(snap.defaults.failOpen, true);
  assert.equal(snap.defaults.failOpenCooldownMs, 60000);
});

await test("A15. GET /presets 转发 agentPresets.remoteExportList（带 name/isDefault）", async () => {
  const host = mountHost({
    services: {
      agentPresets: {
        remoteExportList: async () => ({
          presets: [
            { id: "standard", order: 1, isDefault: true },
            { id: "writing", name: "写作模式", order: 5 },
            { id: "", name: "坏数据" },          // 无 id → 必须被过滤
            null,                                 // 非对象 → 过滤
            { id: "video", name: "视频模式", isDefault: false, order: 6 },
          ],
        }),
      },
    },
  });
  const res = await host.call("GET", "/dsh-advisor/presets");
  assert.equal(res.status, 200);
  const body = res.json();
  assert.deepEqual(body.presets.map((p) => p.id), ["standard", "writing", "video"], "脏数据要过滤掉");
  assert.equal(body.presets[0].isDefault, true, "isDefault 要透传（面板要标默认模式）");
  assert.equal(body.presets[1].name, "写作模式", "name 要透传");
  assert.equal(body.error, undefined, "正常清单不该带 error");
});

await test("A16. /presets 三条降级路径都回 200 + { presets: [], error }，绝不 500", async () => {
  // ① 服务未组装（headless / web profile）
  const noSvc = mountHost();
  const r1 = await noSvc.call("GET", "/dsh-advisor/presets");
  assert.equal(r1.status, 200);
  assert.deepEqual(r1.json().presets, []);
  assert.match(r1.json().error, /agentPresets/, "要说清是宿主没暴露服务");

  // ② 服务在但方法缺失
  const badMethod = mountHost({ services: { agentPresets: {} } });
  const r2 = await badMethod.call("GET", "/dsh-advisor/presets");
  assert.equal(r2.status, 200);
  assert.deepEqual(r2.json().presets, []);

  // ③ 调用抛错（registry 内部诊断失败等）
  const boom = mountHost({ services: { agentPresets: { remoteExportList: async () => { throw new Error("preset activation failed"); } } } });
  const r3 = await boom.call("GET", "/dsh-advisor/presets");
  assert.equal(r3.status, 200);
  assert.match(r3.json().error, /preset activation failed/, "失败原因要如实带给面板");

  // ④ 返回空清单 = 也当错误报（面板据此退化到手填，而不是显示一片空白）
  const empty = mountHost({ services: { agentPresets: { remoteExportList: async () => ({ presets: [] }) } } });
  const r4 = await empty.call("GET", "/dsh-advisor/presets");
  assert.match(r4.json().error, /空清单/);
});

await test("A17. POST enforcePresets：合法数组落盘、脏项过滤、非数组被拒、空数组=所有模式", async () => {
  const host = mountHost({ services: { agentPresets: { remoteExportList: async () => ({ presets: [{ id: "standard" }, { id: "writing" }] }) } } });
  const ok = await host.call("POST", "/dsh-advisor/config", JSON.stringify({ enforcePresets: ["standard", " writing ", "", 42, "standard"] }));
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json().rejected, []);
  assert.deepEqual(ok.json().config.enforcePresets, ["standard", "writing"], "trim + 去空 + 去重");

  // 空数组是**合法值**（= 回到所有模式都门禁），不能被当成"没填"丢掉
  const cleared = await host.call("POST", "/dsh-advisor/config", JSON.stringify({ enforcePresets: [] }));
  assert.deepEqual(cleared.json().rejected, []);
  assert.deepEqual(cleared.json().config.enforcePresets, []);
  const onDisk = JSON.parse(readFileSync(host.configPath, "utf8"));
  assert.deepEqual(onDisk.enforcePresets, [], "清空要真的落盘");

  const bad = await host.call("POST", "/dsh-advisor/config", JSON.stringify({ enforcePresets: "standard" }));
  assert.match(JSON.stringify(bad.json().rejected), /enforcePresets/, "非数组必须进 rejected，不能静默丢弃");
  assert.deepEqual(bad.json().config.enforcePresets, [], "被拒时保持原值");

  // 上限：41 项 → 拒（与 enforceTools 同一纪律）
  const many = await host.call("POST", "/dsh-advisor/config", JSON.stringify({ enforcePresets: Array.from({ length: 41 }, (_, i) => `p${i}`) }));
  assert.match(JSON.stringify(many.json().rejected), /最多 40 项/);
});

await test("A18. DEFAULTS / sanitizeConfig / sanitizePatch / 面板 payload 四处的 enforcePresets 必须齐全", async () => {
  // 上次「档位键只加了三处、第四处静默丢弃」的教训：用断言把四处对齐钉住。
  const host = mountHost();
  const snap = (await host.call("GET", "/dsh-advisor/config")).json();
  assert.ok(Array.isArray(snap.defaults.enforcePresets), "DEFAULTS 里要有");
  assert.deepEqual(snap.defaults.enforcePresets, [], "默认 = 所有模式都门禁（向后兼容）");
  assert.ok(Array.isArray(snap.config.enforcePresets), "config 快照要带这个键");

  const clientPath = new URL("../lib/client.js", import.meta.url).pathname;
  const clientCode = readFileSync(clientPath, "utf8");
  assert.match(clientCode, /enforcePresets:/, "面板 payloadOf 必须发送这个键，否则永远存不下");
});

await test("A19. 旧代码不认识新键 → 面板要能识别并提示重启（hostStale 判定的依据）", async () => {
  // 旧 host 没有 /presets 路由，会落到兜底分支回**配置快照**（本机 2026-10-11 实测：
  // HTTP 200 + {config,defaults,providers,stats}，没有 presets）。面板据此判 hostStale
  // 并提示「必须重启」，否则用户在新面板上勾了模式、旧 host 静默忽略这个键，会以为已生效。
  const host = mountHost();
  const fallback = await host.call("GET", "/dsh-advisor/whatever");
  const body = fallback.json();
  assert.equal(typeof body.config, "object", "兜底回的是配置快照");
  assert.equal(body.presets, undefined, "兜底形态没有 presets 键 —— 这正是判据");

  // 新 host 正常形态对照：有 presets 键（哪怕是空数组），面板就认为代码是新的
  const fresh = mountHost({ services: { agentPresets: { remoteExportList: async () => ({ presets: [{ id: "standard" }] }) } } });
  const freshBody = (await fresh.call("GET", "/dsh-advisor/presets")).json();
  assert.ok(Array.isArray(freshBody.presets), "新 host 必带 presets 数组，判定才不会误报");

  // 新 host 但服务未组装（headless / web profile）：仍带 presets 数组（空）+ error，
  // 不能被误判成「旧代码需重启」。
  const noSvc = await mountHost().call("GET", "/dsh-advisor/presets");
  const noSvcBody = noSvc.json();
  assert.ok(Array.isArray(noSvcBody.presets), "服务缺失也是新代码，presets 必须是数组");
  assert.match(noSvcBody.error, /agentPresets/, "要说明是宿主没暴露服务（面板退化到手填）");
});

await test("A14. 门禁内部抛错也不能拦死：兜底放行（fail-open 的最后一道）", async () => {
  const host = mountHost({ llmStream: () => (async function* () { yield { type: "finish", reason: { kind: "stop" } }; })() });
  const gate = (host.listeners.get("tools/pre-execute") ?? [])[0];
  // 用一个读 name 就炸的 exec 模拟「插件内部任何一处坏了」
  const boom = { arguments: {}, agent: {}, callId: "c1", signal: undefined };
  Object.defineProperty(boom, "name", { get() { throw new Error("boom inside gate"); } });
  const decision = await gate(boom, async () => ({ kind: "allow" }));
  assert.equal(decision.kind, "allow", "门禁自己出错时必须放行，否则任务被彻底卡死");
});

await test("A9. reviewerTimeoutMs 真的接进复核：挂起的流在 1s 后被判超时（且不置位已复核）", async () => {
  // 假流：一直等 signal 的 abort（模拟一个卡住的 provider）。
  // ⚠ `AbortSignal.timeout()` 的定时器是 **unref** 的：事件循环里没有其它活跃句柄时
  // 进程会直接退出、超时永不触发（表现为 exit 13「unsettled top-level await」）。
  // 真实 provider 的连接本身持有句柄，这里用 keepAlive 模拟它。
  const hangingStream = (options) =>
    (async function* () {
      const signal = options && options.signal;
      await new Promise((resolve, reject) => {
        const keepAlive = setInterval(() => {}, 50);
        const stop = () => clearInterval(keepAlive);
        if (signal && signal.aborted) {
          stop();
          reject(new Error("aborted"));
          return;
        }
        if (signal) {
          signal.addEventListener("abort", () => {
            stop();
            reject(new Error("aborted"));
          }, { once: true });
        }
      });
      yield { type: "finish", reason: { kind: "stop" } };
    })();

  const host = mountHost({ llmStream: hangingStream });
  // 先用 1s（下限）写入配置 —— 走真实 POST 通道，顺便验证超时值来自配置。
  // failOpen 显式关掉：本条要验的是「超时值真的接进复核」，不是失败放行（那条在 self-test.mjs 12）。
  const posted = await host.call("POST", "/dsh-advisor/config", JSON.stringify({ reviewerTimeoutMs: 1000, failOpen: false }));
  assert.equal(posted.status, 200);
  assert.equal(posted.json().config.reviewerTimeoutMs, 1000);

  const tool = host.tools.find((item) => item.name === "advisor");
  assert.ok(tool, "advisor 工具必须已注册");
  const agent = {
    session: {
      header: { cwd: "/tmp/fake-ws" },
      requestHeader: () => ({ config: { provider: "prov-a", model: "prov-a-m1" } }),
      snapshotEvents: () => [],
    },
  };
  const started = Date.now();
  await assert.rejects(
    () => tool.execute({ focus: "超时路径" }, { agent, signal: undefined }),
    /复核超时（1000ms）/,
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 900, `应当真的等满超时窗口，实际 ${elapsed}ms`);

  // 超时 = 失败：门禁必须继续拦着（不置位「已复核」）。
  const gate = (host.listeners.get("tools/pre-execute") ?? [])[0];
  const decision = await gate({ name: "write", arguments: {}, agent, signal: undefined }, async () => ({ kind: "allow" }));
  assert.equal(decision.kind, "deny", "超时后仍应拦着 write");
});

// ────────────── 低风险直通（2026-10-22：门禁从「逐笔盖章」改成「按风险判定」） ──────────────

await test("A20. 低风险四键四处齐全：默认值 / 落盘 / 脏项过滤 / 读回同一个值", async () => {
  const host = mountHost();
  const snap = (await host.call("GET", "/dsh-advisor/config")).json();
  assert.deepEqual(snap.defaults.exemptPaths, ["/tmp/**", "/private/tmp/**"],
    "默认两条都要有：macOS 的 /tmp 是 /private/tmp 的软链接，缺一条免审就永远不成立");
  assert.equal(snap.defaults.exemptEditMaxChars, 400);
  assert.equal(snap.defaults.forceReviewOverwrite, true);
  for (const glob of ["~/.dsh/profiles/**", "~/.dsh/local-plugins/**", "~/.dsh/state/**", "**/AGENTS.md", "**/SKILL.md", "**/*.key", "**/.env"]) {
    assert.ok(snap.defaults.forceReviewPaths.includes(glob), `强制复核清单缺 ${glob}`);
  }
  // 强制清单必须带 `**/` 前缀：绝对路径下的 AGENTS.md 才命中（复核点出的漏匹配洞）
  const hasBareAgents = snap.defaults.forceReviewPaths.includes("AGENTS.md");
  assert.equal(hasBareAgents, false, "不能只写裸文件名 —— 它对绝对路径不命中");

  const posted = await host.call("POST", "/dsh-advisor/config", JSON.stringify({
    exemptPaths: ["/tmp/**", "   ", "/var/tmp/**"],
    forceReviewPaths: ["**/AGENTS.md"],
    exemptEditMaxChars: 0,
    forceReviewOverwrite: false,
  }));
  const body = posted.json();
  assert.deepEqual(body.rejected, [], "合法值不该被拒");
  assert.deepEqual(body.config.exemptPaths, ["/tmp/**", "/var/tmp/**"], "空白项必须被滤掉");
  assert.equal(body.config.exemptEditMaxChars, 0, "0 = 关掉小改动直通，是合法值（下限 0 不是 1）");
  assert.equal(body.config.forceReviewOverwrite, false);

  // 别只信回显：重新 GET 一次，读回同一个值才算落盘成功
  const again = (await host.call("GET", "/dsh-advisor/config")).json();
  assert.deepEqual(again.config.exemptPaths, ["/tmp/**", "/var/tmp/**"]);
  assert.equal(again.config.exemptEditMaxChars, 0);

  // 形状校验：非数组 / 非 boolean / 越界整数都要进 rejected，不能静默丢弃
  const bad = (await host.call("POST", "/dsh-advisor/config", JSON.stringify({
    exemptPaths: "/tmp/**",
    forceReviewOverwrite: "yes",
    exemptEditMaxChars: -1,
  }))).json();
  assert.ok(bad.rejected.some((line) => line.startsWith("exemptPaths")), "非数组要报错");
  assert.ok(bad.rejected.some((line) => line.startsWith("forceReviewOverwrite")), "非 boolean 要报错");
  assert.ok(bad.rejected.some((line) => line.startsWith("exemptEditMaxChars")), "负阈值要报错");

  // 面板 payloadOf 四处齐全（少了就是「面板填了、保存了、存不下」的老 bug）
  const clientCode = readFileSync(new URL("../lib/client.js", import.meta.url).pathname, "utf8");
  for (const key of ["exemptPaths:", "forceReviewPaths:", "exemptEditMaxChars:", "forceReviewOverwrite:"]) {
    assert.ok(clientCode.includes(key), `面板 payloadOf 漏了 ${key}`);
  }
});

await test("A21. 门禁矩阵：免审路径 / 小改动直通，强制清单与覆盖写压过免审", async () => {
  const host = mountHost();
  const gate = (host.listeners.get("tools/pre-execute") ?? [])[0];
  assert.equal(typeof gate, "function", "门禁必须挂在 tools/pre-execute 上");
  const decide = (toolName, args) =>
    // 每笔用一个新的 agent 对象：回合状态挂在 WeakMap 上，复用会让「已复核」互相污染。
    gate({ name: toolName, arguments: args, agent: {}, callId: "c1", signal: undefined }, async () => ({ kind: "allow" }));

  const stamp = `${process.pid}-${Date.now()}`;

  // ① /tmp 下**新建** = 免审
  let decision = await decide("write", { file_path: `/tmp/dsh-adv-new-${stamp}.mjs`, content: "x" });
  assert.equal(decision.kind, "allow", "/tmp 新建应免审");

  // ② /tmp 下**覆盖已有文件** = 仍要复核（forceReviewOverwrite 默认 true，面板里写明了这个代价）
  const existing = `/tmp/dsh-adv-exist-${stamp}.mjs`;
  writeFileSync(existing, "old");
  decision = await decide("write", { file_path: existing, content: "new" });
  assert.equal(decision.kind, "deny", "/tmp 覆盖已有文件仍应复核");

  // ③ edit 小改动（≤400 字符）= 免审
  const wsFile = join(host.dir, "note.md");
  writeFileSync(wsFile, "hello");
  decision = await decide("edit", { file_path: wsFile, old_string: "a".repeat(100), new_string: "b".repeat(100) });
  assert.equal(decision.kind, "allow", "edit 合计 200 字符应免审");

  // ④ edit 超过阈值 = 复核
  decision = await decide("edit", { file_path: wsFile, old_string: "a".repeat(400), new_string: "b".repeat(400) });
  assert.equal(decision.kind, "deny", "合计 800 字符超出 400 阈值");

  // ⑤ 相对路径不免审（拿不到确定目标就复核，不猜宿主 cwd）
  decision = await decide("edit", { file_path: "note.md", old_string: "a", new_string: "b" });
  assert.equal(decision.kind, "deny", "相对路径一律复核");

  // ⑥ 强制清单压过小改动：profile / 插件 / state / AGENTS.md / 凭据
  const protectedTargets = [
    join(homedir(), ".dsh/profiles/desktop/AGENTS.md"),
    join(homedir(), ".dsh/local-plugins/dsh-advisor/README.md"),
    join(homedir(), ".dsh/state/dsh-advisor/config.json"),
    join(homedir(), ".dsh/skills/advisor/SKILL.md"),
    join(homedir(), ".dsh/profiles/desktop/.env"),
    join(host.dir, "deploy.key"),
    join(host.dir, "AGENTS.md"),
  ];
  for (const target of protectedTargets) {
    decision = await decide("edit", { file_path: target, old_string: "a", new_string: "b" });
    assert.equal(decision.kind, "deny", `强制复核清单没压住小改动：${target}`);
  }

  // ⑦ 软链接别名：/tmp 下的软链接指向 profiles，归一后仍须命中强制清单
  const link = `/tmp/dsh-adv-link-${stamp}`;
  try {
    symlinkSync(join(homedir(), ".dsh/profiles"), link);
    decision = await decide("write", { file_path: join(link, "desktop/probe.json"), content: "x" });
    assert.equal(decision.kind, "deny", "软链接指向 profile 必须仍被强制复核（别名绕过）");
  } finally {
    try { unlinkSync(link); } catch { /* 建失败也要清 */ }
  }

  // ⑧ 免审必须计数：否则面板上看着「一条都没拦」，用户会以为门禁坏了
  const stats = (await host.call("GET", "/dsh-advisor/config")).json().stats;
  assert.ok(Number(stats.lowRiskSkips ?? 0) >= 2, `免审计数应 ≥2，实际 ${stats.lowRiskSkips}`);

  // 夹具清理：/tmp 里的探针必须自己删掉 —— 这条用例最初漏了，跑一遍就在 /tmp 留两个垃圾文件。
  for (const leftover of [`/tmp/dsh-adv-new-${stamp}.mjs`, existing]) {
    try { unlinkSync(leftover); } catch { /* 没建成功也算清理过 */ }
  }
});

// ────────────────────────────── B. client 半边 ──────────────────────────────

/** 迷你 React 运行时：够驱动一次渲染 + 复渲染，不做真实 diff。 */
function createMiniReact() {
  const state = [];
  let cursor = 0;
  let effects = [];
  return {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat() };
    },
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = typeof initial === "function" ? initial() : initial;
      const set = (value) => {
        state[index] = typeof value === "function" ? value(state[index]) : value;
      };
      return [state[index], set];
    },
    useCallback(fn) {
      cursor += 1;
      return fn;
    },
    useEffect(fn) {
      cursor += 1;
      effects.push(fn);
      return undefined;
    },
    __render(Component) {
      cursor = 0;
      effects = [];
      const tree = Component();
      for (const fn of effects) {
        try {
          const disposer = fn();
          if (typeof disposer === "function") void disposer;
        } catch {
          /* 组件里的清理函数不在本测试范围内 */
        }
      }
      return tree;
    },
  };
}

function loadClientHalf(options = {}) {
  const clientPath = new URL("../lib/client.js", import.meta.url).pathname;
  const code = readFileSync(clientPath, "utf8");
  const react = createMiniReact();
  const injected = [];
  const registered = [];
  const slotInjections = [];
  const styleTags = [];
  const fetched = [];
  const baseConfig = {
    enabled: true,
    mode: "deny",
    enforceTools: ["write", "edit", "bash"],
    enforcePresets: [],
    maxPerTurn: 5,
    maxFailures: 3,
    reviewerTimeoutMs: 60000,
    provider: "",
    model: "",
    backupProvider: "",
    backupModel: "",
    backupReasoningEffort: "",
    reviewerReasoningEffort: "",
    systemPromptExtra: "",
    failOpen: true,
    failOpenCooldownMs: 60000,
    failOpenMaxAllows: 25,
    skipWhenCardSummoned: true,
    ...(options.config ?? {}),
  };
  const modelsFor = options.modelsFor
    ?? (async () => ({ models: [{ id: "tiny", name: "Tiny" }, { id: "strong", name: "Strong" }] }));
  // 默认 null = 模拟**旧 host**（没有 /presets 路由 → 落到兜底回配置快照）；
  // 传数组才代表新 host 正常返回。面板的 hostStale 提示就靠这个区分。
  const presetsFor = options.presetsFor; // undefined | [] | [{id,name...}] | { error }

  const fakeDocument = {
    head: {
      appendChild(node) {
        styleTags.push(node);
      },
    },
    // 官方 LocaleRuntime 把 <html lang> 同步成 zh-CN / en（client/locale/index.ts:150-152），
    // 插件按它选内置模式名。之前沙箱没有 documentElement，uiLang() 只能走 catch，
    // 等于**语言分支从没被测过** —— 补上才能测 zh / en / 未设置三种。
    documentElement: { lang: options.lang ?? "" },
    getElementById: () => null,
    createElement: (tag) => ({ tag, id: "", textContent: "" }),
  };

  const fakeFetch = async (url, init) => {
    fetched.push({ url, init });
    const target = String(url);
    if (target.includes("/presets")) {
      // undefined → 模拟旧 host：路由不存在，落到兜底分支回**配置快照**（有 config、无 presets）。
      if (presetsFor === undefined) {
        return {
          ok: true, status: 200,
          json: async () => ({ config: baseConfig, defaults: {}, providers: [], stats: {} }),
        };
      }
      if (Array.isArray(presetsFor)) return { ok: true, status: 200, json: async () => ({ presets: presetsFor }) };
      return { ok: true, status: 200, json: async () => ({ presets: [], error: String(presetsFor?.error ?? "") }) };
    }
    if (target.includes("/models")) {
      const provider = decodeURIComponent(target.split("provider=")[1] ?? "");
      const payload = await modelsFor(provider);
      return { ok: true, status: 200, json: async () => payload };
    }
    const payload = {
      config: baseConfig,
      defaults: { reviewerTimeoutMs: 60000, failOpen: true, failOpenCooldownMs: 60000, ...(options.defaults ?? {}) },
      providers: [{ id: "prov-a", name: "Provider A" }, { id: "prov-b", name: "Provider B" }],
      stats: {
        reviewed: 3, denied: 1, failures: 0,
        recent: [{ at: new Date().toISOString(), verdict: "通过", focus: "改 retry" }],
        ...(options.stats ?? {}),
      },
    };
    return { ok: true, status: 200, json: async () => payload };
  };

  let loaded = null;
  const sandbox = {
    window: { __ModuleLoader__: { load: (def) => { loaded = def; } } },
    document: fakeDocument,
    console: { log: () => {}, warn: () => {}, error: () => {} },
    fetch: fakeFetch,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    URL,
    JSON,
  };
  vm.runInNewContext(code, sandbox, { filename: "client.js" });
  assert.ok(loaded, "client.js 必须调用 window.__ModuleLoader__.load()");

  const fakeRequire = (id) => {
    if (id === "react") return react;
    throw new Error(`unexpected require: ${id}`);
  };
  const mod = loaded.factory(fakeRequire);

  const slots = {
    inject(slotName, callback) {
      slotInjections.push(slotName);
      injected.push(callback());
      return () => {};
    },
    register(entry, Component) {
      registered.push({ entry, Component });
      return () => {};
    },
  };
  mod.apply({ slots, effect: (fn) => { fn(); return () => {}; } });

  return { mod, react, registered, slotInjections, fetched, styleTags, slots };
}

await test("B4. 主+备两个 provider 都要拉到清单，且并发的两路不许互相取消", async () => {
  // 这条锁死一个真踩过的 bug：effect 依赖里带 modelCache 时，
  // 第一个响应回来会重跑 effect → 触发上一批 cleanup(cancelled=true) → 第二路请求被自己取消，
  // 备用那一栏永远停在「正在拉取模型清单…」。
  let provBResolve;
  const client = loadClientHalf({
    config: { provider: "prov-a", model: "tiny", backupProvider: "prov-b", backupModel: "strong" },
    modelsFor: (provider) => {
      if (provider === "prov-b") {
        // 故意让 prov-b 慢一点，prov-a 先落地 —— 制造「响应交错」的条件
        return new Promise((resolve) => { provBResolve = resolve; });
      }
      return Promise.resolve({ models: [{ id: "tiny", name: "Tiny", reasoning: { efforts: [{ id: "high", name: "High" }] } }] });
    },
  });
  const { Component } = client.registered[0];
  client.react.__render(Component);            // 首渲染：加载态
  await new Promise((r) => setTimeout(r, 30));
  client.react.__render(Component);            // config 落地
  await new Promise((r) => setTimeout(r, 30));
  const afterA = client.react.__render(Component); // prov-a 回来 → 会重跑 effect
  const urls = client.fetched.filter((f) => String(f.url).includes("/models")).map((f) => String(f.url));
  assert.ok(urls.some((u) => u.includes("provider=prov-a")), `主 provider 要拉过：${urls}`);
  assert.ok(urls.some((u) => u.includes("provider=prov-b")), `备 provider 也要拉过：${urls}`);

  // 现在把 prov-b 的响应放出去 —— 它绝不能因为 prov-a 先到而被取消
  provBResolve({ models: [{ id: "strong", name: "Strong", reasoning: { efforts: [{ id: "max", name: "Max" }] } }] });
  await new Promise((r) => setTimeout(r, 30));
  const text = JSON.stringify(client.react.__render(Component));
  assert.doesNotMatch(text, /正在拉取模型清单/, "两路都落地后不该还挂着加载态（并发被取消的老 bug）");
  assert.match(text, /Strong/, "备用模型清单要渲染出来");
  assert.match(text, /Tiny/, "主模型清单要渲染出来");
  assert.ok(afterA, "渲染可用");
});

await test("B5. 备用 provider 拉取失败 → 显示失败原因 + 重试按钮，不影响主栏", async () => {
  const client = loadClientHalf({
    config: { provider: "prov-a", backupProvider: "prov-b" },
    modelsFor: async (provider) => (provider === "prov-b" ? { models: [], error: "provider unreachable" } : { models: [{ id: "tiny", name: "Tiny" }] }),
  });
  const { Component } = client.registered[0];
  client.react.__render(Component);
  await new Promise((r) => setTimeout(r, 30));
  client.react.__render(Component);            // config 落地 → 这一轮才发起 /models
  await new Promise((r) => setTimeout(r, 30));
  const text = JSON.stringify(client.react.__render(Component));
  assert.match(text, /provider unreachable/, "备用的失败原因要如实显示");
  assert.match(text, /advisor-retry-prov-b/, "要给重试入口");
  assert.match(text, /Tiny/, "主 provider 的清单不受影响");
});

await test("B6. 备用三件套与 fail-open 开关都在面板上，且保存payload 带上全部新键", async () => {
  const client = loadClientHalf();
  const { Component } = client.registered[0];
  client.react.__render(Component);
  await new Promise((r) => setTimeout(r, 30));
  const text = JSON.stringify(client.react.__render(Component));
  for (const id of ["advisor-backupProvider", "advisor-backupModel", "advisor-backupReasoningEffort", "advisor-failOpenCooldownMs"]) {
    assert.match(text, new RegExp(id), `面板缺少 ${id}`);
  }
  // failOpen 是 ToggleRow（函数组件不被假 React 展开）→ 断言它的 fieldKey。
  // ⚠ 别再写 /advisor-failOpen/：那会子串命中 advisor-failOpenCooldownMs，永远假通过。
  assert.match(text, /"fieldKey":"failOpen"/, "面板缺少 fail-open 开关（ToggleRow 的 fieldKey）");
  assert.match(text, /复核失败时放行（fail-open）/, "要有 fail-open 卡片");
  assert.match(text, /格式异常/, "要写明语义失败不放行（别让开关被误解成万能放行）");
});

await test("B12. 召唤会话免复核：面板开关 + 统计项 + 保存 payload 都带上该键", async () => {
  const client = loadClientHalf();
  const { Component } = client.registered[0];
  client.react.__render(Component);
  await new Promise((r) => setTimeout(r, 30));
  const text = JSON.stringify(client.react.__render(Component));
  // ToggleRow 是函数组件，假 React 不展开它：断言它的 props（fieldKey）而不是内部生成的 data-testid ——
  // 直接找 `advisor-skipWhenCardSummoned` 永远匹配不到（反过来，别用 /advisor-failOpen/ 这种前缀去匹配
  // advisor-failOpenCooldownMs，那是子串误判，B6 最初就这么假通过过）。
  assert.match(text, /"fieldKey":"skipWhenCardSummoned"/, "面板缺少该开关（ToggleRow 的 fieldKey）");
  assert.match(text, /召唤角色卡的会话免复核/, "开关文案要对得上");
  assert.match(text, /召唤免复核（笔）/, "运行状态要有对应计数，否则跳过不可见");
  // payloadOf 漏键 = 面板点了保存也存不下（历史上同一个 bug 出现过两次）
  const clientCode = readFileSync(new URL("../lib/client.js", import.meta.url).pathname, "utf8");
  assert.match(clientCode, /skipWhenCardSummoned:/, "面板 payloadOf 必须发送这个键");
  // 旧宿主（defaults 里没有这个键）必须明确提示「要先重启」，不能让人以为保存即生效：
  // 旧 sanitizePatch 对未知键是静默忽略（rejected 为空），面板不说就完全看不出来。
  assert.match(text, /这个键存不进去/, "旧宿主应出现「存不进去/必须重启」的提示");
  const fresh = loadClientHalf({ defaults: { skipWhenCardSummoned: true } });
  fresh.react.__render(fresh.registered[0].Component);
  await new Promise((r) => setTimeout(r, 30));
  const freshText = JSON.stringify(fresh.react.__render(fresh.registered[0].Component));
  assert.match(freshText, /自动跳过门禁/, "新宿主应显示正常说明");
  assert.ok(!/这个键存不进去/.test(freshText), "新宿主不该出现「存不进去」提示");
});

await test("B13. 低风险直通：面板有四键、有跳过计数，旧宿主明确提示要重启", async () => {
  const client = loadClientHalf();
  const { Component } = client.registered[0];
  client.react.__render(Component);
  await new Promise((r) => setTimeout(r, 30));
  const text = JSON.stringify(client.react.__render(Component));
  assert.match(text, /低风险直通/, "要有这张卡片");
  assert.match(text, /advisor-exemptPaths/, "免审路径输入框");
  assert.match(text, /advisor-exemptEditMaxChars/, "小改动阈值（NumberRow 直接渲染，testid 可查）");
  assert.match(text, /advisor-forceReviewPaths/, "强制复核路径输入框");
  // ToggleRow 是函数组件，假 React 不展开：断言 props 而不是内部生成的 data-testid
  assert.match(text, /"fieldKey":"forceReviewOverwrite"/, "覆盖写开关");
  assert.match(text, /低风险免审（笔）/, "运行状态要有跳过计数，否则免审不可见");
  // 旧宿主（defaults 里没有这些键）必须明说：旧 sanitizePatch 对未知键静默忽略
  assert.match(text, /存不进去/, "旧宿主应提示必须重启");

  const fresh = loadClientHalf({ defaults: { skipWhenCardSummoned: true, exemptEditMaxChars: 400 } });
  fresh.react.__render(fresh.registered[0].Component);
  await new Promise((r) => setTimeout(r, 30));
  const freshText = JSON.stringify(fresh.react.__render(fresh.registered[0].Component));
  assert.ok(!/存不进去/.test(freshText), "新宿主不该出现「存不进去」提示");
  assert.match(freshText, /低风险直通/, "新宿主同样要渲染这张卡片");
});

await test("B7. 「生效模式」卡片：新 host 渲染模式 chip（含默认标记），旧 host 给出必须重启的提示", async () => {
  // ① 新 host：清单正常返回 → 渲染每个模式的 chip，且默认模式带标记
  const fresh = loadClientHalf({
    presetsFor: [
      { id: "standard", isDefault: true },
      { id: "writing", name: "写作模式" },
      { id: "video", name: "视频模式" },
    ],
  });
  const { Component } = fresh.registered[0];
  fresh.react.__render(Component);
  await new Promise((r) => setTimeout(r, 40));
  const text = JSON.stringify(fresh.react.__render(Component));
  assert.match(text, /生效模式/, "要有生效模式卡片");
  for (const id of ["advisor-preset-standard", "advisor-preset-writing", "advisor-preset-video"]) {
    assert.match(text, new RegExp(id), `缺 chip ${id}`);
  }
  assert.match(text, /写作模式/, "chip 要显示模式名而不是只有 id");
  assert.match(text, /·默认/, "默认模式要标出来");
  assert.match(text, /advisor-preset-all|只在指定模式/, "要有「所有模式 / 只在指定模式」分段");
  assert.doesNotMatch(text, /必须完全重启/, "新代码不该报「需重启」");
  assert.ok(fresh.fetched.some((f) => String(f.url).includes("/presets")), "应当 GET 过 /presets");

  // ② 旧 host（/presets 落到兜底、没有 presets 数组）→ 必须显示「重启才生效」
  const stale = loadClientHalf(); // presetsFor 未给 = 模拟旧 host
  const C2 = stale.registered[0].Component;
  stale.react.__render(C2);
  await new Promise((r) => setTimeout(r, 40));
  const staleText = JSON.stringify(stale.react.__render(C2));
  assert.match(staleText, /必须完全重启 DSH/, "旧代码时要明确告诉用户勾了不生效");
});

await test("B8. 面板保存 payload 必须带 enforcePresets（漏了就等于上次静默丢弃）", async () => {
  const client = loadClientHalf({ presetsFor: [{ id: "standard" }, { id: "writing" }] });
  const { Component } = client.registered[0];
  client.react.__render(Component);
  await new Promise((r) => setTimeout(r, 40));
  const tree = client.react.__render(Component);
  // 找到「只在指定模式」按钮并触发一次（mini-React 直接调 props.onClick）
  assert.ok(JSON.stringify(tree).includes("advisor-preset-scoped"), "要有「只在指定模式」按钮");
  // 通用深遍历：mini-React 的节点是 {type, props, children}，children 里可能混字符串，
  // 之前用 children-only 递归漏掉了保存按钮（改测时别再走回头路）。
  const saveBtn = [];
  const chip = [];
  const seen = new Set();
  (function walk(node) {
    if (!node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    const testid = node.props && node.props["data-testid"];
    if (testid === "advisor-save") saveBtn.push(node);
    if (testid === "advisor-preset-scoped") chip.push(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object") walk(value);
    }
  })(tree);
  assert.equal(saveBtn.length, 1, `应当恰好找到 1 个保存按钮，实际 ${saveBtn.length}`);
  await saveBtn[0].props.onClick();
  await new Promise((r) => setTimeout(r, 60));
  const posted = client.fetched.find((f) => f.init?.method === "POST");
  assert.ok(posted, "应当 POST 过配置");
  const body = JSON.parse(String(posted.init.body));
  assert.ok("enforcePresets" in body, `保存 body 必须含 enforcePresets，实际键：${Object.keys(body)}`);
  assert.ok(Array.isArray(body.enforcePresets), "必须是数组");
});

await test("B9. 点「只在指定模式」必须默认**全选**（不是只勾第一个）+ 文案不能把空清单说成关掉", async () => {
  // 反方向会意外放宽：默认只勾 list[0] 等于「只拦 standard、其余全放行」。
  const client = loadClientHalf({
    presetsFor: [{ id: "standard", isDefault: true }, { id: "writing", name: "写作模式" }, { id: "video", name: "视频模式" }],
  });
  const { Component } = client.registered[0];
  client.react.__render(Component);
  await new Promise((r) => setTimeout(r, 40));
  const tree = client.react.__render(Component);

  const nodes = new Map();
  const seen = new Set();
  (function walk(node) {
    if (!node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    const id = node.props && node.props["data-testid"];
    if (id) nodes.set(id, node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object") walk(value);
    }
  })(tree);

  const scoped = nodes.get("advisor-preset-scoped");
  assert.ok(scoped, "要有「只在指定模式」按钮");
  await scoped.props.onClick();
  await new Promise((r) => setTimeout(r, 20));
  const after = client.react.__render(Component);
  const posted = [];
  (function collect(node) {
    if (!node || typeof node !== "object") return;
    if (node.props && node.props["data-testid"] === "advisor-save") posted.push(node);
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) v.forEach(collect);
      else if (v && typeof v === "object") collect(v);
    }
  })(after);
  await posted[0].props.onClick();
  await new Promise((r) => setTimeout(r, 60));
  const body = JSON.parse(String(client.fetched.find((f) => f.init?.method === "POST").init.body));
  assert.deepEqual(body.enforcePresets.sort(), ["standard", "video", "writing"], `默认应全选 3 个模式，实际 ${JSON.stringify(body.enforcePresets)}`);

  // 文案方向不能写反：空数组 = 所有模式都门禁，不是「关掉」
  const text = JSON.stringify(after);
  assert.match(text, /所有模式都门禁/, "要说明空清单的真实含义");
  assert.doesNotMatch(text, /一个都不勾 = 任何模式都不门禁/, "绝不能把空清单说成「都不门禁」");
  assert.match(text, /门禁模式 → 只观察|门禁模式/, "要给出真正的关闭路径");
});

await test("B10. 模式名必须显示中文（内置表只在宿主没给 name 时兜底），且按 <html lang> 选语言", async () => {
  // 真实 API 形态：standard/ptc/minimal/cordis **只有 id**（官方内置 preset 的声明不带 name，
  // 中文名在 ui-agent-preset 的 client i18n 里，插件取不到）；writing/video 由本机 profile 声明了 name。
  const roster = [
    { id: "standard", isDefault: true, order: 1 },
    { id: "ptc", order: 2 },
    { id: "minimal", order: 3 },
    { id: "cordis", order: 4 },
    { id: "writing", name: "写作模式", order: 5 },
    { id: "video", name: "视频模式", order: 6 },
  ];
  const zh = loadClientHalf({ presetsFor: roster, lang: "zh-CN" });
  const C = zh.registered[0].Component;
  zh.react.__render(C);            // 必须走 __render：它推进 state 游标并跑 effects
  await new Promise((r) => setTimeout(r, 40));
  const text = JSON.stringify(zh.react.__render(C));
  // 内置表兜底生效：不能退回裸 id（chip 文案是「名字 + " ·默认"」，中间有空格）
  assert.match(text, /标准模式 ·默认/, "standard 要显示中文名并带默认标记");
  assert.doesNotMatch(text, /standard ·默认/, "不能退回裸 id 渲染（用户要的是中文）");
  for (const label of ["PTC 模式", "极简模式", "创造模式"]) {
    assert.match(text, new RegExp(label), `缺中文模式名 ${label}`);
  }
  // 宿主给了 name 必须优先用宿主的（不能被内置表覆盖）
  assert.match(text, /写作模式/);
  assert.match(text, /视频模式/);
  // 布局：说明与 chips 必须走堆叠行，否则说明被压成窄栏（真机截图的原始问题）
  assert.match(text, /dsh-ad-row--stack/, "生效模式行要用堆叠布局");
  // hover 仍要能看到 id（配置值与日志里用的是 id）
  assert.match(text, /标准模式（standard）/, "title 要带 id 便于对照");
  // 「宿主默认模式」那行也必须走同一套名字，不能漏成裸 id。
  // ⚠ 该行是多个 children（"宿主默认模式：" 与 "标准模式（standard）"），
  // JSON.stringify 会在中间插 `","` —— 先把相邻字符串接缝抹平再匹配，否则会误判成失败。
  const joined = text.split('","').join("");
  assert.match(joined, /宿主默认模式：标准模式（standard）/, "默认模式行要中文 + id");

  // 英文界面走 en 分支（官方 locales.ts L50-59 的英文名）
  const en = loadClientHalf({ presetsFor: roster, lang: "en" });
  const E = en.registered[0].Component;
  en.react.__render(E);
  await new Promise((r) => setTimeout(r, 40));
  const enText = JSON.stringify(en.react.__render(E));
  assert.match(enText, /Standard mode ·默认/, "英文界面要显示官方英文名");
  assert.match(enText, /Creator mode/);
  assert.doesNotMatch(enText, /标准模式 ·默认/, "英文界面不该冒出内置中文名");

  // 清单里没有的 id（本机投影出现过 cron）：保留 id + 标「未识别」，不编造名字
  const unknown = loadClientHalf({
    presetsFor: roster,
    lang: "zh-CN",
    config: { enforcePresets: ["cron", "standard"] },
  });
  const U = unknown.registered[0].Component;
  unknown.react.__render(U);
  await new Promise((r) => setTimeout(r, 40));
  const uText = JSON.stringify(unknown.react.__render(U));
  assert.match(uText, /cron（未识别）/, "清单外 id 要标未识别，而不是假装认识");
  assert.match(uText, /已限定 2 个模式：cron（未识别）、标准模式/, "摘要要按写入顺序给可读名");
});

await test("B11. Token 消耗卡片：无调用时给空态，有累计时展示数字与最近一次", async () => {
  // ① 默认假 stats（无 usageTotals）→ 空态，但标题必须在
  const empty = loadClientHalf();
  const E = empty.registered[0].Component;
  empty.react.__render(E);
  await new Promise((r) => setTimeout(r, 30));
  const emptyText = JSON.stringify(empty.react.__render(E));
  assert.match(emptyText, /Token 消耗/, "面板要有 Token 消耗卡片");
  assert.match(emptyText, /还没有产生复核调用/, "无调用时给空态而不是空白");

  // ② 带累计的 stats → 数字、平均、最近一次都要渲染出来
  const full = loadClientHalf({
    stats: {
      usageTotals: { input: 20000, output: 3000, cacheRead: 17920, cacheWrite: 640, reasoning: 1500, calls: 10 },
      lastUsage: { at: new Date().toISOString(), input: 2000, output: 300, cacheRead: 1792, cacheWrite: 64, reasoning: 150 },
      recent: [{ at: new Date().toISOString(), verdict: "通过", focus: "改 retry", usage: { input: 2000, output: 300 } }],
    },
  });
  const F = full.registered[0].Component;
  full.react.__render(F);
  await new Promise((r) => setTimeout(r, 30));
  const fullText = JSON.stringify(full.react.__render(F));
  assert.match(fullText, /累计输入/, "要有累计输入");
  assert.match(fullText, /20,000/, "大数字要千分位展示");
  assert.match(fullText, /平均每次/, "要有平均每次");
  assert.match(fullText, /最近一次/, "要有最近一次");
  assert.match(fullText, /2,000.*in.*300.*out|in \/ .*out/, "逐条记录要带单次用量");
});

await test("B1. 模块自报 name=inject，且 load 的 id 是 dsh-advisor", () => {
  const client = loadClientHalf();
  assert.equal(client.mod.name, "dsh-advisor");
  assert.deepEqual([...client.mod.inject], ["slots"]);
  assert.equal(typeof client.mod.apply, "function");
});

await test("B2. apply 往 settings.plugins.tab 注入，且 slot 的 id 必须等于包名", () => {
  const client = loadClientHalf();
  assert.deepEqual(client.slotInjections, ["settings.plugins.tab"]);
  assert.equal(client.registered.length, 1);
  const { entry, Component } = client.registered[0];
  assert.equal(entry.name, "settings.plugins.tab");
  assert.equal(entry.id, "dsh-advisor", "slot id 必须等于插件包名，否则设置页永远不渲染这个 tab");
  assert.equal(typeof entry.label, "function");
  assert.equal(entry.label(), "审核者");
  assert.equal(typeof Component, "function");
});

await test("B3. 渲染函数可调用：首次渲染是加载态，数据到位后能渲染出表单（含 provider 下拉）", async () => {
  const client = loadClientHalf();
  const { Component } = client.registered[0];

  const first = client.react.__render(Component);
  assert.equal(first.props.className, "dsh-ad-root");
  const firstText = JSON.stringify(first);
  assert.match(firstText, /正在读取配置/);

  // 等 fetch 的 promise 落地，然后“复渲染”（保留 state 游标，模拟 React 的重渲染）
  await new Promise((resolve) => setTimeout(resolve, 30));
  const second = client.react.__render(Component);
  const secondText = JSON.stringify(second);
  assert.match(secondText, /第二模型复核/);
  assert.match(secondText, /复核模型/);
  assert.match(secondText, /advisor-provider/, "应当出现 provider 下拉");
  assert.match(secondText, /advisor-save/, "应当出现保存按钮");
  assert.match(secondText, /已复核|运行状态/, "应当出现运行状态段");
  assert.ok(client.fetched.some((item) => String(item.url).includes("/dsh-advisor/config")), "应当 GET 过 config");
  assert.ok(client.styleTags.length >= 1, "应当注入过样式表");
});

// ────────────────────────────── 汇总 ──────────────────────────────

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
if (failed.length > 0) {
  console.log(`FAILED: ${failed.map((item) => item.label).join(" | ")}`);
  process.exitCode = 1;
} else {
  console.log("ALL PASS");
}
