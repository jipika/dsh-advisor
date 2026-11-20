// dsh-advisor 自测：纯 node，不启动 DSH。
//
// 用最小的 fake ctx / fake agent / fake llm 流把六条验收断言跑完。
// 运行：node test/self-test.mjs

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { apply } from "../lib/index.js";

// ────────────────────────────── 测试脚手架 ──────────────────────────────

const MISSING_CONFIG = join(tmpdir(), "dsh-advisor-self-test-nonexistent-config.json");

function makeCtx(llmStream, llmExtra, services) {
  const tools = [];
  /** 与 tools 同下标：注册时传的第二参（`{ when }` 等）—— when 谓词要对它做断言。 */
  const toolOptions = [];
  /** 与 tools 同下标：这次注册是否还在注册表里（disposer 被调用过 → false）。 */
  const live = [];
  const listeners = new Map();
  const routes = [];
  const ctx = {
    // 真实 cordis 语义：`ctx.get(name)` 是软取，服务没组装时给 undefined（属性式访问
    // 才抛 "cannot get property … without inject"）。插件读模式/预设清单走的就是这条路。
    get: (name) => (services === undefined ? undefined : services[name]),
    tools: {
      register(definition, options) {
        const index = tools.length;
        tools.push(definition);
        toolOptions.push(options);
        live.push(true);
        // 真实宿主：disposer 把这一项从注册表里摘掉（再调用一次是 no-op）。
        return () => {
          live[index] = false;
        };
      },
    },
    llm: {
      stream: llmStream ?? (() => (async function* () {})()),
      ...(llmExtra ?? {}),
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
    // webServer 路由经 ctx.inject 惰性注入（真实宿主同款）；测试给一个假 webServer，
    // 让「设置路由注册」这条路也被覆盖，而不是让插件里的 ctx.inject 直接抛错。
    inject(services, fn) {
      const scoped = {
        webServer: {
          register(definition) {
            routes.push(definition);
            return () => {};
          },
        },
      };
      const disposer = fn(scoped);
      return typeof disposer === "function" ? disposer : () => {};
    },
  };
  return { ctx, tools, toolOptions, live, listeners, routes };
}

function makeAgent({ provider = "fake-provider", model = "fake-model", cwd = "/tmp/fake-ws", events = [], preset } = {}) {
  return {
    // header.agentPreset 是**创建时**的事实；真值权威在投影（见 self-test 的 25-27 条）。
    session: {
      header: { cwd, ...(preset === undefined ? {} : { agentPreset: preset }) },
      requestHeader: () => ({ config: { provider, model } }),
      snapshotEvents: () => events,
    },
  };
}

/** 假的 sessionProjections：stateOf 一律回给定值（undefined=服务在但 key 没注册）。 */
function projectionServices(value) {
  return {
    sessionProjections: {
      stateOf: () => value,
    },
  };
}

function textStream(text) {
  return () =>
    (async function* () {
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text };
      yield { type: "block-end", index: 0, block: { type: "text", text } };
      yield { type: "finish", reason: { kind: "stop" } };
    })();
}

function errorStream(kind = "error", code = "FAKE_FAILURE", message = "upstream exploded") {
  return () =>
    (async function* () {
      yield { type: "finish", reason: { kind, failure: { code, message } } };
    })();
}

/** 把插件装进一个 fake ctx，返回可以驱动门禁与工具的小把手。 */
function mount({ llmStream, llmExtra, config, services, configPath } = {}) {
  const {ctx, tools, toolOptions, live, listeners, routes } = makeCtx(llmStream, llmExtra, services);
  apply(ctx, { configPath: configPath ?? MISSING_CONFIG, config: config ?? {} });
  const gate = async (toolName, agent) => {
    const handler = (listeners.get("tools/pre-execute") ?? [])[0];
    assert.ok(handler, "tools/pre-execute listener 必须已注册");
    return handler({ name: toolName, arguments: {}, agent, signal: undefined }, async () => ({ kind: "allow" }));
  };
  const preStep = async (agent, turn, step) => {
    const handler = (listeners.get("agent/pre-step") ?? [])[0];
    assert.ok(handler, "agent/pre-step listener 必须已注册");
    return handler({ agent, messages: [], turn, step, signal: undefined }, async () => ({ kind: "enter", messages: [] }));
  };
  return { ctx, tools, toolOptions, live, listeners, routes, gate, preStep, tool: tools[0] };
}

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

// ────────────────────────────── 断言 ──────────────────────────────

const DENY_TEXT = [
  "不通过",
  "- 问题 1：src/retry.ts:42 的分支在超时路径返回 undefined —— 未验证的断言",
  "- 问题 2：没有覆盖 timeout=0 的用例",
  "- 问题 3：错误信息吞掉了上游 code",
  "建议：先补 timeout 路径的断言，再收工。",
].join("\n");

await test("1. apply 不抛错；注册 advisor 工具；挂上 tools/pre-execute 与 agent/pre-step", () => {
  const mounted = mount();
  assert.equal(mounted.tools.length, 1, "应当只注册一个工具");
  assert.equal(mounted.tools[0].name, "advisor");
  assert.ok(mounted.listeners.has("tools/pre-execute"), "缺 tools/pre-execute");
  assert.ok(mounted.listeners.has("agent/pre-step"), "缺 agent/pre-step");
  assert.equal(typeof mounted.tools[0].execute, "function");
  assert.deepEqual(Object.keys(mounted.tools[0].parameters.properties), ["focus"]);
});

await test("2. 未复核：write → deny；read（不在名单）→ 放行", async () => {
  const mounted = mount();
  const agent = makeAgent();
  const denied = await mounted.gate("write", agent);
  assert.equal(denied.kind, "deny");
  assert.match(denied.reason, /advisor/, "拒绝理由必须告诉模型去调 advisor");
  assert.ok(denied.reason.length > 20, "拒绝理由要有可执行指引");
  const allowed = await mounted.gate("read", agent);
  assert.equal(allowed.kind, "allow", "read 不在 enforceTools 名单里，必须放行");
});

await test("3. 调 advisor（fake llm 回「不通过 + 三条问题」）→ 返回含该文本且开头标裁决；随后 write 放行", async () => {
  const mounted = mount({ llmStream: textStream(DENY_TEXT) });
  const agent = makeAgent();
  const out = await mounted.tool.execute({ focus: "改 retry 逻辑" }, { agent, signal: undefined });
  assert.match(out.text, /不通过/);
  assert.ok(out.text.startsWith("🛡 advisor：不通过"), `裁决必须写在开头，实际：${out.text.slice(0, 40)}`);
  assert.match(out.text, /src\/retry\.ts:42/);
  assert.match(out.text, /问题 3/);
  const allowed = await mounted.gate("write", agent);
  assert.equal(allowed.kind, "allow", "复核成功后 write 必须放行");
});

await test("4. 同一 turn 内 pre-step 不复位；turn 推进后才重新拦", async () => {
  const mounted = mount({ llmStream: textStream("通过\n- 没有问题\n建议：继续。") });
  const agent = makeAgent();
  await mounted.tool.execute({}, { agent, signal: undefined });
  assert.equal((await mounted.gate("write", agent)).kind, "allow");
  await mounted.preStep(agent, 1, 2); // 同一 turn 的下一个 step
  assert.equal((await mounted.gate("write", agent)).kind, "allow", "同一 turn 内复核必须持续有效");
  await mounted.preStep(agent, 1, 3);
  assert.equal((await mounted.gate("write", agent)).kind, "allow", "同一 turn 的第 3 个 step 仍然有效");
  await mounted.preStep(agent, 2, 1); // turn 推进
  assert.equal((await mounted.gate("write", agent)).kind, "deny", "新 turn 必须重新复核");
});

await test("5. fake llm 报 error + failOpen:false → 如实抛错，且不置位「已复核」（严格模式）", async () => {
  const mounted = mount({ llmStream: errorStream("error", "FAKE_FAILURE", "upstream exploded"), config: { failOpen: false } });
  const agent = makeAgent();
  await assert.rejects(
    () => mounted.tool.execute({}, { agent, signal: undefined }),
    /复核模型以 error 结束 \[FAKE_FAILURE\]：upstream exploded/,
  );
  const stillDenied = await mounted.gate("write", agent);
  assert.equal(stillDenied.kind, "deny", "failOpen=false 时复核失败后门必须继续拦着");
});

await test("6. mode=off 完全放行；mode=ask 返回 {kind:'ask'}", async () => {
  const off = mount({ config: { mode: "off" } });
  assert.equal((await off.gate("write", makeAgent())).kind, "allow");

  const ask = mount({ config: { mode: "ask" } });
  const decision = await ask.gate("bash", makeAgent());
  assert.equal(decision.kind, "ask");
  assert.match(decision.reason, /advisor/, "ask 模式同样要指出 advisor");
  assert.equal(typeof decision.displayReason, "object");
  assert.equal(typeof decision.displayReason.zh, "string");
});

await test("7. 额外：复核持续失败到 maxFailures → 放行（防死锁逃生口；failOpen=false 的严格模式）", async () => {
  const mounted = mount({ llmStream: errorStream("error", "E_FAIL", "boom"), config: { maxFailures: 2, failOpen: false } });
  const agent = makeAgent();
  await mounted.preStep(agent, 1, 1);
  await assert.rejects(() => mounted.tool.execute({}, { agent, signal: undefined }));
  assert.equal((await mounted.gate("write", agent)).kind, "deny", "第 1 次失败（1 < maxFailures）后仍应拦");
  await assert.rejects(() => mounted.tool.execute({}, { agent, signal: undefined }));
  assert.equal((await mounted.gate("write", agent)).kind, "allow", "失败达 maxFailures（2 >= 2）后必须放行（防死锁）");
});

await test("8. 额外：拿不到 provider/model 路由 → 如实报错、不置位（failOpen=false）", async () => {
  const mounted = mount({ llmStream: textStream("通过"), config: { failOpen: false } });
  const agent = {
    session: { header: {}, requestHeader: () => undefined, snapshotEvents: () => [] },
  };
  await assert.rejects(
    () => mounted.tool.execute({}, { agent, signal: undefined }),
    /无法确定复核模型的 provider\/model/,
  );
  assert.equal((await mounted.gate("edit", agent)).kind, "deny");
});

// ── 新增：fail-open / 备用路由 / 冷却窗口 ──

/** 可以按「打到哪个模型」分流 fake 流的 llm：主失败、备成功（或全失败）。 */
function scriptedStream(script) {
  return (options) => {
    const key = `${options.provider}/${options.model}`;
    const kind = Object.prototype.hasOwnProperty.call(script, key) ? script[key] : script["*"];
    if (kind === "ok") return textStream("通过\n- 没有问题\n建议：继续。")(options);
    if (kind === "bad") return textStream("我没什么可说的")(options);
    if (kind === "abort") {
      return (async function* () {
        yield { type: "finish", reason: { kind: "aborted", failure: { code: "ABORTED", message: "cancelled" } } };
      })();
    }
    return errorStream("error", kind === "notfound" ? "UNKNOWN_MODEL" : "E_FAIL", `scripted failure for ${key}`)(options);
  };
}

await test("12. fail-open 默认开：复核失败不抛错，返回「已放行」文本，紧接的工具被放行", async () => {
  const mounted = mount({ llmStream: scriptedStream({ "*": "fail" }) });
  const agent = makeAgent();
  const out = await mounted.tool.execute({}, { agent, signal: undefined });
  assert.match(out.text, /fail-open 放行/, `应告知放行，实际：${out.text.slice(0, 120)}`);
  assert.match(out.text, /E_FAIL|scripted failure/, "要把失败原因如实给出去");
  const allowed = await mounted.gate("write", agent);
  assert.equal(allowed.kind, "allow", "复核跑不起来时不能卡住正常任务");
});

await test("13. 主路由失败一次 → 内部自动切备用；裁决来自备用且标明", async () => {
  const mounted = mount({
    llmStream: scriptedStream({ "fake-provider/fake-model": "fail", "backup-prov/backup-model": "ok" }),
    config: { backupProvider: "backup-prov", backupModel: "backup-model" },
  });
  const agent = makeAgent();
  const out = await mounted.tool.execute({}, { agent, signal: undefined });
  assert.ok(out.text.startsWith("🛡 advisor：通过"), `备用成功要给出真裁决，实际：${out.text.slice(0, 60)}`);
  assert.match(out.text, /备用模型完成复核/, "要如实说明这次是备用完成的");
  const allowed = await mounted.gate("write", agent);
  assert.equal(allowed.kind, "allow");
});

await test("14. 备用也失败 → 返回错误文本而不是抛错，且不静默假装复核过", async () => {
  const mounted = mount({
    llmStream: scriptedStream({ "*": "fail" }),
    config: { backupProvider: "backup-prov", backupModel: "backup-model" },
  });
  const agent = makeAgent();
  const out = await mounted.tool.execute({}, { agent, signal: undefined });
  assert.match(out.text, /复核未能执行/, "主备都失败要如实报告");
  assert.ok(!/🛡 advisor：通过/.test(out.text), "绝不能把失败伪装成通过");
  assert.match(out.text, /备用 backup-prov\/backup-model/, "两条路由都要出现在尝试记录里");
});

await test("15. 语义失败（模型回了话但没裁决）→ 不 fail-open、不换备用、门禁继续拦", async () => {
  const seen = [];
  const recording = (options) => {
    seen.push(`${options.provider}/${options.model}`);
    return textStream("我没什么可说的")(options);
  };
  const mounted = mount({
    llmStream: recording,
    config: { backupProvider: "backup-prov", backupModel: "backup-model", failOpen: true },
  });
  const agent = makeAgent();
  await assert.rejects(
    () => mounted.tool.execute({}, { agent, signal: undefined }),
    /没有给出有效裁决/,
  );
  assert.deepEqual(seen, ["fake-provider/fake-model"], "语义失败不该再打备用（复核基础设施是好的）");
  assert.equal((await mounted.gate("write", agent)).kind, "deny", "语义失败必须继续拦，不能静默放行");
});

await test("16. 冷却窗口=0 → 只放行紧接着的一个动作，下一个仍拦", async () => {
  const mounted = mount({
    llmStream: scriptedStream({ "*": "fail" }),
    config: { failOpenCooldownMs: 0 },
  });
  const agent = makeAgent();
  await mounted.tool.execute({}, { agent, signal: undefined });
  assert.equal((await mounted.gate("write", agent)).kind, "allow", "失败后紧接的动作放行");
  assert.equal((await mounted.gate("edit", agent)).kind, "deny", "一次性 pass 用完必须恢复拦截");
});

await test("17. 冷却窗口内不再白等复核；窗口过后恢复拦截（按时间而非按 turn 复位）", async () => {
  let calls = 0;
  const mounted = mount({
    llmStream: (options) => { calls += 1; return errorStream("error", "E_FAIL", "boom")(options); },
    config: { failOpenCooldownMs: 40 }, // 40ms 的窗口，好让「过期后恢复拦截」可测
  });
  const agent = makeAgent();
  await mounted.tool.execute({}, { agent, signal: undefined });
  assert.equal(calls, 1);
  assert.equal((await mounted.gate("write", agent)).kind, "allow");
  assert.equal((await mounted.gate("edit", agent)).kind, "allow", "窗口内直接放行（不再每次都等一轮超时）");
  assert.equal(calls, 1, "放行期间不该再去打复核模型");
  await new Promise((resolve) => setTimeout(resolve, 60));
  await mounted.preStep(agent, 2, 1);
  assert.equal((await mounted.gate("write", agent)).kind, "deny", "窗口过后必须恢复复核");
});

await test("18. provider 以 aborted 结束（会话没取消）算基础设施故障 → 可 fail-open；真·会话取消则不放行", async () => {
  // ① provider 自己 aborted：没有 session signal，不该被当成用户取消
  const providerSide = mount({ llmStream: scriptedStream({ "*": "abort" }), config: { failOpen: true } });
  const a1 = makeAgent();
  const out = await providerSide.tool.execute({}, { agent: a1, signal: undefined });
  assert.match(out.text, /fail-open 放行/, "provider 侧 aborted 属于故障，可以放行");

  // ② 会话真的中止：signal.aborted = true → 抛错、不放行、不置位
  const ctrl = new AbortController();
  const abortedStream = () => (async function* () {
    yield { type: "finish", reason: { kind: "aborted", failure: { code: "ABORTED", message: "cancelled" } } };
  })();
  const mounted = mount({ llmStream: abortedStream, config: { failOpen: true } });
  const agent = makeAgent();
  ctrl.abort();
  await assert.rejects(
    () => mounted.tool.execute({}, { agent, signal: ctrl.signal }),
    /复核被取消（会话已中止）/,
  );
  assert.equal((await mounted.gate("write", agent)).kind, "deny", "用户取消 ≠ 故障，不能借它放行");
});

await test("19. 备用与主同一路由 → 不去重打第二次；备用只填一半 → 不启用", async () => {
  const seen = [];
  const mounted = mount({
    llmStream: (options) => { seen.push(`${options.provider}/${options.model}`); return errorStream("error", "E", "x")(options); },
    config: { backupProvider: "fake-provider", backupModel: "fake-model" },
  });
  await mounted.tool.execute({}, { agent: makeAgent(), signal: undefined });
  assert.deepEqual(seen, ["fake-provider/fake-model"], "同一路由不该重试");

  const seen2 = [];
  const half = mount({
    llmStream: (options) => { seen2.push(`${options.provider}/${options.model}`); return errorStream("error", "E", "x")(options); },
    config: { backupProvider: "backup-prov", backupModel: "" },
  });
  await half.tool.execute({}, { agent: makeAgent(), signal: undefined });
  assert.deepEqual(seen2, ["fake-provider/fake-model"], "备用配置不完整不该生效");
});

await test("20. 备用沿用主档位但备家不支持 → 去掉档位再打（配置错位不烧一整轮）", async () => {
  const seen = [];
  const mounted = mount({
    llmStream: (options) => {
      seen.push({ route: `${options.provider}/${options.model}`, effort: options.reasoningEffort ?? null });
      if (options.provider === "backup-prov") return textStream("通过\n- 无\n建议：继续。")();
      return errorStream("error", "E", "primary down")();
    },
    // 只有 deepseek-official 那套真实 resolveModelInfo 形状：备家只到 high
    llmExtra: {
      resolveModelInfo: async (provider) => (provider === "backup-prov"
        ? { provider, id: "backup-model", name: "B", reasoning: { efforts: [{ id: "low", name: "Low" }, { id: "high", name: "High" }] } }
        : { provider, id: "x", name: "x", reasoning: { efforts: [{ id: "off", name: "Off" }, { id: "max", name: "Max" }] } }),
    },
    config: { provider: "fake-provider", model: "fake-model", reviewerReasoningEffort: "max",
      backupProvider: "backup-prov", backupModel: "backup-model" },
  });
  const out = await mounted.tool.execute({}, { agent: makeAgent(), signal: undefined });
  assert.equal(seen[0].effort, "max", "主家支持 max，照原样下发");
  assert.ok(!("effort" in seen[1]) || seen[1].effort === null, `备家不支持 max 应去掉档位，实际：${JSON.stringify(seen[1])}`);
  assert.equal(seen[1].effort, null, "备用那一次必须不带 reasoningEffort（走它自己的默认档）");
  assert.match(out.text, /默认档复核/, "去掉档位要如实告知，不能静默改语义");
});

await test("21. 没有 resolveModelInfo（老宿主）→ 不猜档位，原样下发", async () => {
  const seen = [];
  const mounted = mount({
    llmStream: (options) => { seen.push(options.reasoningEffort ?? null); return textStream("通过\n- 无\n建议：继续。")(); },
    config: { reviewerReasoningEffort: "high" },
  });
  await mounted.tool.execute({}, { agent: makeAgent(), signal: undefined });
  assert.deepEqual(seen, ["high"], "探测不到元数据时绝不擅自丢档位");
});

await test("22. 窗内笔数预算：用完恢复拦截，并把 failures 推上 maxFailures 收敛（不死锁）", async () => {
  let calls = 0;
  const mounted = mount({
    llmStream: () => { calls += 1; return errorStream("error", "E_FAIL", "boom")(); },
    config: { failOpen: true, failOpenCooldownMs: 60000, failOpenMaxAllows: 2, maxFailures: 4, enforceTools: ["write", "edit", "bash"] },
  });
  const agent = makeAgent();
  await mounted.tool.execute({}, { agent, signal: undefined });
  assert.equal((await mounted.gate("write", agent)).kind, "allow", "第 1 笔让过");
  assert.equal((await mounted.gate("edit", agent)).kind, "allow", "第 2 笔让过");
  assert.equal((await mounted.gate("bash", agent)).kind, "deny", "预算用完必须恢复拦截（纯时钟会把整窗都放开）");
  // 被拦 → 模型再调 advisor → 又一次 infra 失败 → 重新开窗 + failures 累积
  await mounted.tool.execute({}, { agent, signal: undefined });
  assert.equal(calls, 2, "恢复拦截后必须真的重新复核过");
  assert.equal((await mounted.gate("write", agent)).kind, "allow", "新窗重置预算");
  await mounted.tool.execute({}, { agent, signal: undefined });
  await mounted.tool.execute({}, { agent, signal: undefined });
  assert.equal((await mounted.gate("write", agent)).kind, "allow", "failures 达 maxFailures 必须走 softAllow 收敛");
});

await test("23. 主 infra 失败 + 备用语义失败 → 记一次切换，走语义分支（不放行、不再换）", async () => {
  const seen = [];
  const mounted = mount({
    llmStream: (options) => {
      seen.push(`${options.provider}/${options.model}`);
      if (options.provider === "fake-provider") return errorStream("error", "E_DOWN", "primary down")();
      return textStream("我没什么可说的")(); // 备用回了话但没有裁决
    },
    config: { backupProvider: "backup-prov", backupModel: "backup-model", failOpen: true },
  });
  const agent = makeAgent();
  await assert.rejects(
    () => mounted.tool.execute({}, { agent, signal: undefined }),
    /没有给出有效裁决/,
    "备用给出的是语义失败 → 绝不能按 infra 放行",
  );
  assert.deepEqual(seen, ["fake-provider/fake-model", "backup-prov/backup-model"], "主失败确实换到了备用");
  assert.equal((await mounted.gate("write", agent)).kind, "deny", "语义失败继续拦，且不再打第三次");
  assert.deepEqual(seen.length, 2, "语义失败不该再触发第三轮尝试");
});

await test("24. failOpen=false + maxFailures=1：连续语义失败也必须收敛到放行（用户问的死锁路径）", async () => {
  const mounted = mount({
    llmStream: () => textStream("我没什么可说的")(),
    config: { failOpen: false, maxFailures: 1 },
  });
  const agent = makeAgent();
  await mounted.preStep(agent, 1, 1);
  await assert.rejects(() => mounted.tool.execute({}, { agent, signal: undefined }), /没有给出有效裁决/);
  assert.equal((await mounted.gate("write", agent)).kind, "allow", "maxFailures=1 时第一次失败后必须放行，否则永久卡死");
  // 再失败一次仍然放行（不会退回拦截），直到 turn 推进才重新要求复核
  await assert.rejects(() => mounted.tool.execute({}, { agent, signal: undefined }));
  assert.equal((await mounted.gate("write", agent)).kind, "allow");
  await mounted.preStep(agent, 2, 1);
  assert.equal((await mounted.gate("write", agent)).kind, "deny", "新 turn 复位后重新要求复核");
});

// ── 按模式（agent preset）启用 ──

/** 造一个带假投影的 ctx：stateOf(session,'agentPreset') 回给定值。 */
const projServices = (value) => ({
  sessionProjections: { stateOf: (_session, key) => (key === "agentPreset" ? value : undefined) },
});

await test("25. enforcePresets 为空（默认）→ 所有模式都门禁，与加功能前行为一致", async () => {
  const mounted = mount({ llmStream: () => errorStream()(), services: projServices("writing") });
  const agent = makeAgent();
  assert.equal((await mounted.gate("write", agent)).kind, "deny", "默认不限定模式时写作模式也要拦");
});

await test("26. 限定模式：命中→拦，未命中→直通（写作模式关掉门禁）", async () => {
  const mounted = mount({
    llmStream: () => errorStream()(),
    config: { enforcePresets: ["standard"] },
    services: projServices("standard"),
  });
  const inMode = makeAgent();
  assert.equal((await mounted.gate("write", inMode)).kind, "deny", "standard 在名单里，必须照拦");

  const writing = mount({
    llmStream: () => errorStream()(),
    config: { enforcePresets: ["standard"] },
    services: projServices("writing"),
  });
  assert.equal((await writing.gate("write", makeAgent())).kind, "allow", "写作模式不在名单里必须直通");
  assert.equal((await writing.gate("bash", makeAgent())).kind, "allow");
});

await test("27. 投影优先于 header（hotswap 中间态：header 是创建时旧值）", async () => {
  // header=standard（创建时），投影已前移到 writing → 必须按 writing 判定 = 直通
  const mounted = mount({
    llmStream: () => errorStream()(),
    config: { enforcePresets: ["standard"] },
    services: projServices("writing"),
  });
  const agent = makeAgent({ preset: "standard" });
  assert.equal((await mounted.gate("write", agent)).kind, "allow", "读 header 会误拦；必须以投影为准");

  // 反向：header=writing、投影=standard → 该拦
  const m2 = mount({
    llmStream: () => errorStream()(),
    config: { enforcePresets: ["standard"] },
    services: projServices("standard"),
  });
  assert.equal((await m2.gate("write", makeAgent({ preset: "writing" }))).kind, "deny", "投影说 standard 就要拦");
});

await test("28. 服务缺失（ctx.get 给 undefined）→ 退回 header.agentPreset", async () => {
  const mounted = mount({
    llmStream: () => errorStream()(),
    config: { enforcePresets: ["standard"] },
    services: {}, // 有 ctx.get，但没组装 sessionProjections
  });
  assert.equal((await mounted.gate("write", makeAgent({ preset: "standard" }))).kind, "deny", "header 兜底命中");
  assert.equal((await mounted.gate("write", makeAgent({ preset: "writing" }))).kind, "allow", "header 兜底未命中→直通");
});

await test("29. 模式完全读不到 + 限定了模式 → 放行但必须计数（不静默失效）", async () => {
  const mounted = mount({ llmStream: () => errorStream()(), config: { enforcePresets: ["standard"] } });
  const agent = makeAgent(); // 没 header.agentPreset、也没投影服务
  assert.equal((await mounted.gate("write", agent)).kind, "allow", "未知模式默认不门禁（反向会在 headless 卡死）");

  // 「不静默」是可验证的：走真实 GET /config 看 stats.presetUnknownSkips 涨没涨
  const res = { status: 0, body: "", writeHead(s) { this.status = s; }, end(c) { if (c !== undefined) this.body += String(c); } };
  const req = { method: "GET", url: "/dsh-advisor/config", on() {} };
  mounted.routes[0].handler(req, res);
  const body = JSON.parse(res.body);
  assert.equal(typeof body.stats.presetUnknownSkips, "number", "面板必须能看到这个计数");
  assert.ok(body.stats.presetUnknownSkips >= 1, `读不到模式要计入 presetUnknownSkips，实际 ${body.stats.presetUnknownSkips}`);

  // 未限定（默认）时读不到模式不算「跳过」，不该污染这个计数
  const plain = mount({ llmStream: () => errorStream()() });
  await plain.gate("write", makeAgent());
  const res2 = { status: 0, body: "", writeHead(s) { this.status = s; }, end(c) { if (c !== undefined) this.body += String(c); } };
  plain.routes[0].handler({ method: "GET", url: "/dsh-advisor/config", on() {} }, res2);
  void res2; // enforcePresets 为空 → 直接门禁，不查模式
});

await test("30. advisor 工具在未启用的模式里不去打模型，只说明原因（省一次调用）", async () => {
  let calls = 0;
  const mounted = mount({
    llmStream: () => { calls += 1; return textStream("通过\n- 无\n建议：继续。")(); },
    config: { enforcePresets: ["standard"] },
    services: projServices("video"),
  });
  const out = await mounted.tool.execute({}, { agent: makeAgent(), signal: undefined });
  assert.equal(calls, 0, "未启用的模式绝不能去打复核模型");
  assert.match(out.text, /不在生效模式/, "要如实说明为什么没复核");
  assert.match(out.text, /video/, "要把当前模式写出来，别让人以为审过了");
  assert.match(out.text, /设置 → 插件 → Advisor/, "要给改回去的路径");
});

await test("31. enforcePresets 非空但一个都没命中任何会话时，工具与门禁口径一致", async () => {
  // 门禁 allow + 工具跳过，两边必须是同一个判定函数，不能一个认一个不认
  const mounted = mount({
    llmStream: () => textStream("通过\n- 无")(),
    config: { enforcePresets: ["ptc"] },
    services: projServices("cordis"),
  });
  const agent = makeAgent();
  assert.equal((await mounted.gate("write", agent)).kind, "allow");
  const out = await mounted.tool.execute({}, { agent, signal: undefined });
  assert.match(out.text, /不在生效模式/, "门禁放行的模式，工具也必须说没启用");
});

await test("9. 复核上下文带上「最近工具活动」：配对 / 未配对标未返回 / 被拒折叠 / 排除自身", async () => {
  const captured = [];
  const mounted = mount({
    llmStream: (options) => {
      captured.push(options);
      return textStream("通过\n- 没有问题\n建议：继续。")();
    },
  });
  // 先让门禁真的拒掉一次 write(callId=c9)，验证折叠标注。
  // ⚠ 目标必须落在「强制复核清单」里：`/tmp/**.txt` 自 2026-10-22 起属于低风险直通，
  // 拿它当夹具会让门禁直接放行、denied 记录为空，这条用例就会莫名失败。
  const forcedPath = join(homedir(), ".dsh/profiles/desktop/probe.json");
  const agent = makeAgent({
    events: [
      { type: "user/message", data: { message: { role: "user", content: [{ type: "text", text: "跑个命令" }] } } },
      { type: "tool/call", data: { callId: "c1", name: "bash", arguments: JSON.stringify({ command: "echo hi" }) } },
      { type: "tool/result", data: { message: { toolCallId: "c1", content: [{ type: "text", text: "hi" }] } } },
      { type: "tool/call", data: { callId: "c2", name: "write", arguments: JSON.stringify({ file_path: "/tmp/x.txt", content: "0123456789" }) } },
      { type: "tool/call", data: { callId: "c3", name: "bash", arguments: JSON.stringify({ command: "sleep 5" }) } },
      { type: "tool/call", data: { callId: "c9", name: "write", arguments: JSON.stringify({ file_path: forcedPath, content: "nope" }) } },
      { type: "tool/call", data: { callId: "c4", name: "advisor", arguments: "{}" } },
      { type: "tool/result", data: { message: { toolCallId: "c4", content: [{ type: "text", text: "🛡 advisor：通过" }] } } },
    ],
  });
  const deniedHandler = mounted.listeners.get("tools/pre-execute")[0];
  const denied = await deniedHandler({ name: "write", agent, callId: "c9", arguments: { file_path: forcedPath } }, async () => ({ kind: "allow" }));
  assert.equal(denied.kind, "deny", "强制清单里的路径必须被拦（否则这条用例测不到折叠标注）");
  const out = await mounted.tool.execute({ focus: "检查上下文" }, { agent, signal: undefined });
  assert.match(out.text, /通过/);
  const text = captured[0].messages[0].content[0].text;
  assert.match(text, /最近工具活动/);
  assert.match(text, /待复核的数据/);
  assert.match(text, /- bash: echo hi → hi/);
  assert.match(text, /- write: \/tmp\/x\.txt（写入 10 字符）/);
  assert.match(text, /- bash: sleep 5 → \[尚未返回\]/);
  assert.match(text, /被门禁拒绝/);
  assert.ok(!text.includes("🛡 advisor：通过"), "advisor 自身的调用与裁决不得进上下文（防递归放大）");
});

await test("10. 格式异常 / 无法判断 = 没有裁决：抛错、不置位、门禁继续拦", async () => {
  const markup = mount({ llmStream: textStream('｜｜DSML｜｜ invoke name="Read" ｜｜DSML｜｜') });
  const a1 = makeAgent();
  await assert.rejects(() => markup.tool.execute({}, { agent: a1, signal: undefined }), /没有给出有效裁决/);
  assert.equal((await markup.gate("write", a1)).kind, "deny", "格式异常后必须继续拦");
  const vague = mount({ llmStream: textStream("嗯，我需要更多信息才能判断。") });
  const a2 = makeAgent();
  await assert.rejects(() => vague.tool.execute({}, { agent: a2, signal: undefined }), /没有给出有效裁决/);
  assert.equal((await vague.gate("write", a2)).kind, "deny", "无法判断后必须继续拦");
  // 但真正的裁决仍然放行
  const ok = mount({ llmStream: textStream("通过\n- 没问题\n建议：继续。") });
  const a3 = makeAgent();
  await ok.tool.execute({}, { agent: a3, signal: undefined });
  assert.equal((await ok.gate("write", a3)).kind, "allow");
});

await test("11. usage 被记录（cacheRead / reasoning / 思考档位下发）", async () => {
  const captured = [];
  const mounted = mount({
    llmStream: (options) => {
      captured.push(options);
      return (async function* () {
        yield { type: "usage", usage: { inputTokens: 2000, outputTokens: 300, cacheReadTokens: 1792, cacheWriteTokens: 0, reasoningTokens: 0 } };
        yield { type: "text-delta", text: "通过\n- 没问题\n建议：继续。" };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  });
  const agent = makeAgent();
  await mounted.tool.execute({}, { agent, signal: undefined });
  assert.equal(captured[0].reasoningEffort, undefined, "默认跟随 provider：不得下发 reasoningEffort（保留思考）");
  const offMount = mount({ llmStream: (o) => { captured.push(o); return (async function* () { yield { type: "text-delta", text: "通过\n建议：继续。" }; yield { type: "finish", reason: { kind: "stop" } }; })(); }, config: { reviewerReasoningEffort: "off" } });
  await offMount.tool.execute({}, { agent: makeAgent(), signal: undefined });
  assert.equal(captured[1].reasoningEffort, "off", "显式配置 off 时才下发");
  const route = mounted.routes.find((r) => r.path === "/dsh-advisor");
  assert.ok(route, "缺 /dsh-advisor 路由");
  let payload = null;
  const res = { writeHead: () => {}, end: (body) => { payload = JSON.parse(body) } };
  await route.handler({ url: "/dsh-advisor/config", method: "GET" }, res);
  assert.ok(payload, "路由没返回 JSON");
  assert.equal(payload.stats.lastUsage.cacheRead, 1792, "usage.cacheRead 应进入 stats");
  assert.equal(payload.stats.usageTotals.input, 2000, "usage 累计应进入 stats");
});

await test("32. 成功复核的 recent 条目附带单次用量快照（只记数字不存正文）", async () => {
  const mounted = mount({
    llmStream: () => (async function* () {
      yield { type: "usage", usage: { inputTokens: 2000, outputTokens: 300, cacheReadTokens: 1792, cacheWriteTokens: 64, reasoningTokens: 150 } };
      yield { type: "text-delta", text: "通过\n- 没问题\n建议：继续。" };
      yield { type: "finish", reason: { kind: "stop" } };
    })(),
  });
  await mounted.tool.execute({}, { agent: makeAgent(), signal: undefined });
  const route = mounted.routes.find((r) => r.path === "/dsh-advisor");
  let payload = null;
  await route.handler({ url: "/dsh-advisor/config", method: "GET" }, { writeHead: () => {}, end: (body) => { payload = JSON.parse(body); } });
  const last = payload.stats.recent.at(-1);
  assert.equal(last.verdict, "通过");
  assert.equal(last.usage.input, 2000, "recent 应带单次 input");
  assert.equal(last.usage.output, 300, "recent 应带单次 output");
  assert.equal(last.usage.reasoning, 150, "recent 应带单次 reasoning");
  assert.ok(!("content" in last.usage) && !("text" in last.usage), "用量快照只记数字，不能带正文");
});

// ── 召唤会话免复核（只读 dsh-card-summon 的 summons.json）──
//
// 每个用例一个独立临时目录：判定缓存按「路径 + mtime」命中，同路径复用会让
// 「换了状态却没重读」这种真 bug 在测试里被缓存掩盖掉。
const SUMMON_ROOT = mkdtempSync(join(tmpdir(), "dsh-advisor-summon-"));

/** 造一份召唤状态表，并把 DSH_CARD_SUMMON_STATE 指过去。 */
function summonState(name, records) {
  const dir = join(SUMMON_ROOT, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "summons.json"), JSON.stringify(records));
  process.env.DSH_CARD_SUMMON_STATE = dir;
  return dir;
}

/** 会话 id 在真实宿主里是 agent.id（`session-<uuid>` 形态）；makeAgent 默认没有，这里补。 */
function makeAgentWithId(id) {
  return { ...makeAgent(), id };
}

const RP_RECORD = {
  fullPath: "local://2025-11-19/已分类/校园/示例卡.png",
  name: "示例角色扮演卡",
  chars: 1200,
  minorConfirmed: false,
  at: "2026-10-20T00:00:00.000Z",
};

await test("33. 召唤中的会话：写操作直通，且 advisor 工具不打复核模型", async () => {
  summonState("hit", { "session-rp-hit": RP_RECORD });
  let calls = 0;
  const mounted = mount({
    llmStream: () => {
      calls += 1;
      return (async function* () {
        yield { type: "text-delta", text: "通过\n- 不该被调用\n建议：无。" };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  });
  const agent = makeAgentWithId("session-rp-hit");
  const allowed = await mounted.gate("write", agent);
  assert.equal(allowed.kind, "allow", "召唤会话的写操作应当直接放行");
  assert.equal((await mounted.gate("edit", agent)).kind, "allow", "同一会话的 edit 也应放行");
  const out = await mounted.tool.execute({}, { agent, signal: undefined });
  assert.match(out.text, /角色扮演/, "工具应说明为什么跳过");
  assert.match(out.text, /示例角色扮演卡/, "工具应带上召唤中的卡名");
  assert.equal(calls, 0, "跳过路径绝不能调复核模型");
});

await test("34. 召唤中但配置关闭（skipWhenCardSummoned=false）：照旧拦", async () => {
  summonState("disabled", { "session-rp-off": RP_RECORD });
  const mounted = mount({ config: { skipWhenCardSummoned: false } });
  assert.equal(
    (await mounted.gate("write", makeAgentWithId("session-rp-off"))).kind,
    "deny",
    "配置关掉后必须回到原来的门禁行为",
  );
});

await test("35. 状态文件缺失 / 坏 JSON / 无该会话记录：一律不跳过", async () => {
  const agent = makeAgentWithId("session-rp-missing");
  // ① 文件根本不存在
  process.env.DSH_CARD_SUMMON_STATE = join(SUMMON_ROOT, "does-not-exist");
  assert.equal((await mount().gate("write", agent)).kind, "deny", "读不到状态表时必须照旧复核");
  // ② 坏 JSON
  const brokenDir = join(SUMMON_ROOT, "broken");
  mkdirSync(brokenDir, { recursive: true });
  writeFileSync(join(brokenDir, "summons.json"), "{ not json");
  process.env.DSH_CARD_SUMMON_STATE = brokenDir;
  assert.equal((await mount().gate("write", agent)).kind, "deny", "坏 JSON 不能被当成免审");
  // ③ 表里没有本会话
  summonState("other-session", { "session-someone-else": RP_RECORD });
  assert.equal((await mount().gate("write", agent)).kind, "deny", "别的会话的召唤记录不能免掉本会话");
});

await test("36. 召唤解除后立即恢复门禁（判定不缓存结论）", async () => {
  const dir = summonState("revoked", { "session-rp-revoke": RP_RECORD });
  const mounted = mount();
  const agent = makeAgentWithId("session-rp-revoke");
  assert.equal((await mounted.gate("write", agent)).kind, "allow", "召唤中应放行");
  // 模拟 card_unsummon：记录被删掉，状态文件仍在（只是空表）。
  writeFileSync(join(dir, "summons.json"), JSON.stringify({}));
  rmSync(join(dir, "summons.json"));
  assert.equal((await mounted.gate("write", agent)).kind, "deny", "解除召唤后下一笔写操作就必须恢复复核");
});

await test("37. 配置往返：POST skipWhenCardSummoned=false 后 GET 读到 false，非法值被拒", async () => {
  // ⚠ 必须给独立的配置路径：POST 会把配置落盘，若写进共享的 MISSING_CONFIG，
  // 下一次跑测试时那个文件已存在且带着 skipWhenCardSummoned=false —— 前 36 条
  // 用例就会带着「免复核已关闭」起跑（真踩过：第一次全过、第二次 33/36 挂）。
  const mounted = mount({ configPath: join(SUMMON_ROOT, "config-roundtrip.json") });
  const route = mounted.routes.find((r) => r.path === "/dsh-advisor");
  let payload = null;
  const res = { writeHead: () => {}, end: (body) => { payload = JSON.parse(body); } };
  await route.handler({
    url: "/dsh-advisor/config",
    method: "POST",
    on: (event, cb) => {
      if (event === "data") cb(JSON.stringify({ skipWhenCardSummoned: false }));
      if (event === "end") cb();
    },
  }, res);
  assert.equal(payload.config.skipWhenCardSummoned, false, "POST 后应即时读到 false");
  assert.deepEqual(payload.rejected, [], "合法布尔值不该被拒");
  // 非法值必须被拒且不改内存里的值
  await route.handler({
    url: "/dsh-advisor/config",
    method: "POST",
    on: (event, cb) => {
      if (event === "data") cb(JSON.stringify({ skipWhenCardSummoned: "nope" }));
      if (event === "end") cb();
    },
  }, res);
  assert.equal(payload.config.skipWhenCardSummoned, false, "非法值不得覆盖已有配置");
  assert.equal(payload.rejected.length, 1, "非法值必须出现在 rejected 里");
});

// ────────────────────────── 工具退役（注册 / 注销 + when 谓词） ──────────────────────────
// 停用不等于「留个调用即回已停用」的桩：停用后注册表里就不该有它。
// 两道保险：① enabled=false ⇒ 直接调 disposer 摘掉注册（宿主认不认 when 都成立）；
//          ② 新宿主上 when 谓词再按 agent 收窄（召唤会话 / 模式白名单）。

await test("38. 停用（enabled=false）：工具根本不注册 —— 不是留个「已停用」的桩", async () => {
  // 真机踩过：宿主 dsh-tools 的 register(definition) 只有一个参数（没有 when / 按步激活），
  // 光靠 when 谓词退役，工具会一直出现在工具表里，模型白调一次才回「已停用」。
  const mounted = mount({ config: { enabled: false } });
  assert.equal(mounted.tools.length, 0, "停用后不该注册 advisor 工具");
});

await test("38b. 面板保存 enabled=false 后当场注销注册（不等下一步、不等重启）", async () => {
  const mounted = mount({ configPath: join(SUMMON_ROOT, "config-retire.json"), config: { enabled: true } });
  assert.equal(mounted.tools.length, 1, "开启状态应已注册");
  const route = mounted.routes.find((r) => r.path === "/dsh-advisor");
  let payload = null;
  const res = { writeHead: () => {}, end: (body) => { payload = JSON.parse(body); } };
  const post = async (body) => route.handler({
    url: "/dsh-advisor/config",
    method: "POST",
    on: (event, cb) => {
      if (event === "data") cb(JSON.stringify(body));
      if (event === "end") cb();
    },
  }, res);

  await post({ enabled: false });
  // ⚠ 别看 payload.config.enabled：这是 inline config 装配（测试脚手架 `config: {...}`），
  // readConfig 会被 inline 值盖住，回的是旧值。判定「有没有生效」看注册表。
  assert.equal(payload.ok, true, "POST 应写盘成功");
  assert.equal(mounted.live[0], false, "关掉门禁后必须立刻摘掉 advisor 注册");

  await post({ enabled: true });
  assert.equal(mounted.live[0], false, "被摘掉的旧注册不能复活");
  assert.equal(mounted.live[1], true, "重新开启应重新注册一项");
});

await test("39. 开启且非召唤：工具照常参与这一步（when=true）", async () => {
  const mounted = mount({ config: { enabled: true } });
  assert.equal(await mounted.toolOptions[0].when({ agent: makeAgent() }), true);
});

await test("40. 召唤会话（skipWhenCardSummoned）：工具同样退役，而不是等着被调用再回「角色扮演跳过」", async () => {
  summonState("tool-retire", { "session-rp-tool": RP_RECORD });
  const mounted = mount({ config: { skipWhenCardSummoned: true } });
  const agent = makeAgentWithId("session-rp-tool");
  assert.equal(await mounted.toolOptions[0].when({ agent }), false);
});

await test("41. when 谓词必须 total：判定抛错也只能回落 true（抛错会挂掉整个 step 准备）", async () => {
  const mounted = mount({ config: { enabled: true } });
  const when = mounted.toolOptions[0].when;
  // 传一个读 header 就炸的 agent：summonSessionIdOf 内部抛错 → 兜底 true
  const hostile = {
    get session() {
      throw new Error("boom");
    },
  };
  assert.equal(await when({ agent: hostile }), true, "谓词不得把异常漏给宿主");
});

await test("42. 模式不在 enforcePresets 白名单（如写作模式）：工具同样退役", async () => {
  const standard = mount({ config: { enforcePresets: ["standard"] }, services: projServices("standard") });
  assert.equal(await standard.toolOptions[0].when({ agent: makeAgent() }), true, "名单内的模式要留着工具");
  const writing = mount({ config: { enforcePresets: ["standard"] }, services: projServices("writing") });
  assert.equal(await writing.toolOptions[0].when({ agent: makeAgent() }), false, "不生效的模式不该看到复核工具");
});

await test("43. 模式读不出来（unknown）：保留工具（与门禁 unknown 不拦同一口径，别误撤）", async () => {
  const mounted = mount({ config: { enforcePresets: ["standard"] }, services: projServices(undefined) });
  assert.equal(await mounted.toolOptions[0].when({ agent: makeAgent() }), true);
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
