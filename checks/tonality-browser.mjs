// 句中换主音功能的浏览器端到端检查（CDP）。
// 用法：CHROMIUM_BIN=/path/to/chromium node checks/tonality-browser.mjs
// 与 checks/browser.mjs 一样需要可启动的 Chromium；无浏览器时跳过应由 CI 安装。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createPracticeServer } from "../server.mjs";

async function until(predicate, description, tries = 100) {
  for (let attempt = 0; attempt < tries; attempt++) {
    if (await predicate()) return;
    await delay(70);
  }
  throw new Error("Timed out: " + description);
}

const directory = await mkdtemp(join(tmpdir(), "pitchloom-tonality-"));
const server = createPracticeServer();
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = "http://127.0.0.1:" + server.address().port;
const browser = spawn(process.env.CHROMIUM_BIN ?? "chromium", [
  "--headless", "--disable-gpu", "--autoplay-policy=no-user-gesture-required",
  "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1",
  "--window-size=930,1024", "--user-data-dir=" + join(directory, "profile"), "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });

let info = "";
const pageErrors = [];
browser.stderr.on("data", chunk => { info += chunk; });
browser.once("error", error => { throw error; });

try {
  await until(() => info.includes("DevTools listening on ws://127.0.0.1:"), "local browser started");
  const port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(info)[1];
  const tabs = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
  const socket = new WebSocket(tabs.find(item => item.type === "page").webSocketDebuggerUrl);
  await once(socket, "open");
  let sequence = 0;
  const pending = new Map();
  socket.addEventListener("message", event => {
    const msg = JSON.parse(event.data);
    if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method === "Runtime.exceptionThrown") {
      pageErrors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    }
  });
  function send(method, params = {}) {
    const id = ++sequence;
    const reply = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error("CDP timeout: " + method)); }, 10_000);
      pending.set(id, result => { clearTimeout(timer); resolve(result); });
    });
    socket.send(JSON.stringify({ id, method, params }));
    return reply;
  }
  async function js(expression) {
    const outcome = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (outcome.error) throw new Error(outcome.error.message);
    if (outcome.result?.exceptionDetails) {
      throw new Error(outcome.result.exceptionDetails.exception?.description ?? outcome.result.exceptionDetails.text);
    }
    return outcome.result?.result?.value;
  }
  async function setSelect(id, value) {
    await js(`(() => {
      const el = document.getElementById(${JSON.stringify(id)});
      el.value = ${JSON.stringify(String(value))};
      el.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
  }
  const click = id => js(`document.getElementById(${JSON.stringify(id)}).click()`);
  const waitPosition = async predicate => until(() => js(`(() => {
    const t = window.__pitchloom.state.playTime;
    return ${predicate};
  })()`), "playback position condition", 120);

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 392, height: 840, deviceScaleFactor: 2, mobile: true });
  await send("Page.navigate", { url: origin });
  await until(() => js(`document.querySelectorAll('#beat-cards button').length === 8`), "practice rendered");

  // 1. 初始为平均律，默认方案已备好（第 5 拍 = 第二小节首拍，新主音 G）。
  const initial = await js(`(() => ({
    mode: document.getElementById('tuning-mode').value,
    change: document.getElementById('change-beat').value,
    tonic: document.getElementById('new-tonic').value,
    plan: window.__pitchloom.state.tonality,
    kinds: window.__pitchloom.view.beats.map(b => b.targetKind),
    cards: document.querySelectorAll('#beat-cards button').length,
  }))()`);
  assert.equal(initial.mode, "equal");
  assert.deepEqual(initial.plan, { mode: "equal", changeBeat: 4, tonic: 7 });
  assert.equal(initial.change, "4");
  assert.equal(initial.tonic, "7");
  assert.deepEqual(initial.kinds, ["equal", "equal", "equal", "rest", "equal", "equal", "equal", "equal"]);

  // 2. 切到纯律：换调后的拍使用 G 调纯律目标，数值与模型一致（A4 沿用 440 标准参考）。
  await setSelect("tuning-mode", "just");
  const just = await js(`(() => {
    const b = window.__pitchloom.view.beats;
    const et = m => 440 * 2 ** ((m - 69) / 12);
    return {
      mode: window.__pitchloom.state.tonality.mode,
      hz4: b[4].targetHz, hz5: b[5].targetHz, hz6: b[6].targetHz, hz7: b[7].targetHz,
      deg5: b[5].degree, deg6: b[6].degree, deg7: b[7].degree,
      expectG: et(67), expectE: et(67) * (5 / 3) / 2,
      expectD: et(67) * (3 / 2) / 2, expectC: et(67) * (4 / 3) / 2,
      card6: document.querySelector('[data-beat="5"]').textContent.replace(/\\s+/g, " "),
      panelMode: document.querySelector('.tonality').dataset.mode,
      summary: document.getElementById('summary').textContent,
    };
  })()`);
  assert.equal(just.mode, "just");
  assert.ok(Math.abs(just.hz4 - just.expectG) < 1e-6);
  assert.ok(Math.abs(just.hz5 - just.expectE) < 0.01);
  assert.ok(Math.abs(just.hz6 - just.expectD) < 0.01);
  assert.ok(Math.abs(just.hz7 - just.expectC) < 0.01);
  assert.deepEqual([just.deg5, just.deg6, just.deg7], [6, 5, 4]);
  assert.match(just.card6, /6 级/u);
  assert.match(just.card6, /G调纯律/u);
  assert.equal(just.panelMode, "just");
  assert.doesNotMatch(just.summary, /无可用目标/);

  // 3. 「在选中拍换主音」：选中第 6 拍 E4 后点击按钮，换调点与新主音跟随该拍。
  await js(`document.querySelector('[data-beat="5"]').click()`);
  await click("apply-focus-change");
  const focusPlan = await js(`window.__pitchloom.state.tonality`);
  assert.deepEqual(focusPlan, { mode: "just", changeBeat: 5, tonic: 4 });
  assert.match(await js(`document.getElementById('notice').textContent`), /已在 2\.2 拍（E4）换主音为 E/u);

  // 4. 把新主音改成 A：G 调式外的 G4（第 5 拍）与 C4（第 8 拍）音级无法确定。
  await setSelect("change-beat", "4");
  await setSelect("new-tonic", "9");
  await js(`document.querySelector('[data-beat="4"]').click()`);
  const unresolved = await js(`(() => {
    const b = window.__pitchloom.view.beats;
    return {
      u4: { kind: b[4].targetKind, status: b[4].status, hz: b[4].targetHz, cents: b[4].cents, cov: b[4].coverage },
      u7: { kind: b[7].targetKind, status: b[7].status, hz: b[7].targetHz, cents: b[7].cents },
      card4Text: document.querySelector('[data-beat="4"] strong').textContent,
      card4Target: document.querySelector('[data-beat="4"] .beat-target')?.textContent ?? "",
      card7Text: document.querySelector('[data-beat="7"] strong').textContent,
      card7Target: document.querySelector('[data-beat="7"] .beat-target')?.textContent ?? "",
      detail: document.getElementById('selected-beat').textContent,
      summary: document.getElementById('summary').textContent,
      dataTarget4: document.querySelector('[data-beat="4"]').dataset.target,
    };
  })()`);
  assert.equal(unresolved.u4.kind, "unresolved");
  assert.equal(unresolved.u4.status, "no-target");
  assert.equal(unresolved.u4.hz, null);
  assert.equal(unresolved.u4.cents, null);
  assert.ok(unresolved.u4.cov > 0.5, "实唱覆盖仍应存在");
  assert.equal(unresolved.u7.kind, "unresolved");
  assert.equal(unresolved.u7.status, "no-target");
  assert.equal(unresolved.card4Text, "无可用目标");
  assert.match(unresolved.card4Target, /没有可用目标/u);
  assert.match(unresolved.card4Target, /仍可听实唱/u);
  assert.equal(unresolved.card7Text, "无可用目标");
  assert.match(unresolved.card7Target, /没有可用目标/u);
  assert.equal(unresolved.dataTarget4, "unresolved");
  assert.match(unresolved.detail, /没有可用目标/u);
  assert.match(unresolved.summary, /2 拍没有可用目标/u);

  // 5. 无目标拍仍可复听原始实唱：播放第 5 拍，位置落在 2.40–3.00 s 区间。
  await click("play-beat");
  await waitPosition(`t !== null && t >= 2.35 && t < 3.05`);
  const beatPos = await js(`document.getElementById('play-position').textContent`);
  assert.match(beatPos, /2\.\d{2} s/);
  await click("stop");
  await delay(150);

  // 6. 播放整句途中切回平均律：播放不中断、录音位置持续前进；判分恢复平均律。
  await setSelect("new-tonic", "7");
  await setSelect("change-beat", "4");
  await click("play-all");
  await waitPosition(`t !== null && t > 0.5`);
  const beforeSwitch = await js(`window.__pitchloom.state.playTime`);
  await setSelect("tuning-mode", "equal");
  const afterSwitchState = await js(`(() => ({
    mode: window.__pitchloom.view.tonality.mode,
    kind5: window.__pitchloom.view.beats[5].targetKind,
    hz5: window.__pitchloom.view.beats[5].targetHz,
    expected: 440 * 2 ** ((64 - 69) / 12),
    cents5: window.__pitchloom.view.beats[5].cents,
  }))()`);
  assert.equal(afterSwitchState.mode, "equal");
  assert.equal(afterSwitchState.kind5, "equal");
  assert.ok(Math.abs(afterSwitchState.hz5 - afterSwitchState.expected) < 1e-6);
  assert.ok(typeof afterSwitchState.cents5 === "number");
  const samples = [];
  for (let i = 0; i < 5; i++) {
    await delay(220);
    samples.push(await js(`window.__pitchloom.state.playTime`));
  }
  assert.ok(samples[4] > samples[0] + 0.3, "切换后播放位置应继续前进: " + JSON.stringify(samples));
  assert.ok(samples[0] >= beforeSwitch - 0.2, "切换不应把录音位置重置");
  await click("stop");

  // 7. 切回平均律后目标试听恢复：听目标和节拍能正常起播并推进位置。
  await click("play-guide");
  await waitPosition(`t !== null && t > 0.2`);
  const guidePos = await js(`document.getElementById('play-position').textContent`);
  assert.match(guidePos, /\d\.\d{2} s/);
  await click("stop");

  // 7b. 曲线分界的边缘情形：换调点为第 1 拍（index 0），或选在柳枝的休止拍
  //     （index 3，1.80–2.40 s）时，首个 after 段必须正好是换调拍本身。
  await setSelect("tuning-mode", "just");
  await setSelect("change-beat", "0");
  assert.equal(
    await js(`window.__pitchloom.view.beats.findIndex(b => b.segment === "after")`), 0,
  );
  await setSelect("change-beat", "3");
  const restEdge = await js(`(() => ({
    idx: window.__pitchloom.view.beats.findIndex(b => b.segment === "after"),
    kind: window.__pitchloom.view.beats[3].targetKind,
    segment: window.__pitchloom.view.beats[3].segment,
    start: window.__pitchloom.view.beats[3].start,
  }))()`);
  assert.equal(restEdge.idx, 3);
  assert.equal(restEdge.kind, "rest");
  assert.equal(restEdge.segment, "after");
  assert.ok(Math.abs(restEdge.start - 1.8) < 1e-9);
  // 恢复默认换调点（第 5 拍），供第 8 步保存往返的断言使用。
  await setSelect("change-beat", "4");

  // 8. 保存纯律方案 → 刷新 → 从本机记录打开：方案与逐拍结果恢复，控件冻结；
  //    回到练习台后控件恢复可用。
  await setSelect("tuning-mode", "just");
  await click("save");
  await until(() => js(`document.querySelectorAll('#journal li button').length > 0`), "journal entry saved");
  await js(`document.querySelector('#journal li button').click()`);
  await until(() => js(`window.__pitchloom.state.saved !== null`), "saved review opened");
  const restored = await js(`(() => ({
    tonality: window.__pitchloom.state.saved.tonality,
    modeDisabled: document.getElementById('tuning-mode').disabled,
    changeDisabled: document.getElementById('change-beat').disabled,
    cardJust: document.querySelector('[data-beat="5"] .beat-target')?.textContent ?? "",
    working: document.getElementById('working-mode').textContent,
  }))()`);
  assert.deepEqual(restored.tonality, { mode: "just", changeBeat: 4, tonic: 7 });
  assert.equal(restored.modeDisabled, true);
  assert.equal(restored.changeDisabled, true);
  assert.match(restored.cardJust, /纯律/u);
  assert.match(restored.working, /纯律/u);
  await click("back-to-work");
  await until(() => js(`window.__pitchloom.state.saved === null`), "back to working");
  assert.equal(await js(`document.getElementById('tuning-mode').disabled`), false);

  assert.deepEqual(pageErrors, [], "页面不应有未捕获异常: " + pageErrors.join(" | "));
  console.log("PASS: 句中换主音纯律目标、无可用目标标记与实唱复听、切回平均律判分/试听恢复且录音位置保持、保存往返");
  socket.close();
} finally {
  browser.kill();
  await new Promise(resolve => browser.once("close", resolve));
  await new Promise(resolve => server.close(resolve));
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
