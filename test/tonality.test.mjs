import test from "node:test";
import assert from "node:assert/strict";
import { phrases, makeScore } from "../src/score/phrases.mjs";
import {
  defaultTonalityFor, describeTonality, justTarget, justTargetAt,
  makeTonalScore, normalizeTonality, tonicName,
} from "../src/score/tonality.mjs";
import { sampleRate, scoreSignal, takeSignal } from "../src/signals/samples.mjs";
import { gradeTake } from "../src/analysis/pitch.mjs";
import { reviewCsv, summarize } from "../src/review/results.mjs";
import { captureReview, readJournal, saveReview } from "../src/session/practice.mjs";

const [willow, tide] = phrases;
const [firstTake] = willow.takes;

function close(actual, expected, within) {
  assert.ok(Math.abs(actual - expected) < within, actual + " outside " + expected + " ± " + within);
}

const WILLOW_JUST = { mode: "just", changeBeat: 4, tonic: 7 }; // 第 5 拍起换 G 调

test("默认换调点落在第二小节首拍，新主音取该拍所写音名", () => {
  assert.deepEqual(defaultTonalityFor(willow), { mode: "equal", changeBeat: 4, tonic: 7 });
  assert.deepEqual(defaultTonalityFor(tide), { mode: "equal", changeBeat: 3, tonic: 2 });
  const oneNote = { meter: 4, notes: [69] };
  assert.deepEqual(defaultTonalityFor(oneNote), { mode: "equal", changeBeat: 0, tonic: 9 });
  assert.equal(tonicName(7), "G");
  assert.equal(tonicName(1), "C♯");
});

test("纯律目标锚定实测 A4，按新调大调音级比计算，变化音没有音级目标", () => {
  const tonic = justTarget(67, 7, 442); // G4 = G 调 1 级
  assert.equal(tonic.degree, 1);
  close(tonic.hz, 442 * 2 ** (-2 / 12), 1e-6);

  const e = justTarget(64, 7, 442); // E4 = G 调 6 级（低八度折算）
  assert.equal(e.degree, 6);
  close(e.hz, 442 * 2 ** (-2 / 12) * (5 / 3) / 2, 0.01);

  close(justTarget(62, 7, 442).hz, 442 * 2 ** (-2 / 12) * (3 / 2) / 2, 0.01); // D4 = 5 级
  close(justTarget(60, 7, 442).hz, 442 * 2 ** (-2 / 12) * (4 / 3) / 2, 0.01); // C4 = 4 级

  // C♯4 不属于 G 自然大调：音级不能确定。
  assert.equal(justTarget(61, 7, 442), null);
  // 实测 A4 改变时，所有纯律目标按同一比例跟随，不另设基准。
  close(justTarget(64, 7, 438).hz / justTarget(64, 7, 442).hz, 438 / 442, 1e-9);
  // 主音选 G3 还是 G4，经八度折算后目标频率完全相同。
  close(justTargetAt(64, 55, 442).hz, justTargetAt(64, 67, 442).hz, 1e-9);
  assert.equal(justTarget(61, 99, 442), null);
});

test("换调前保持平均律目标，换调拍（含）之后使用新调纯律目标", () => {
  const score = makeTonalScore(willow, 442, WILLOW_JUST);
  const baseline = makeScore(willow, 442);
  assert.equal(score.length, willow.notes.length);

  assert.equal(score[3].targetHz, null);
  assert.equal(score[3].targetKind, "rest");
  for (const i of [0, 1, 2]) {
    assert.equal(score[i].targetHz, baseline[i].targetHz);
    assert.equal(score[i].targetKind, "equal");
    assert.equal(score[i].segment, "before");
  }

  assert.equal(score[4].targetKind, "just");
  assert.equal(score[4].degree, 1);
  assert.equal(score[4].segment, "after");
  assert.equal(score[4].tonic, 7);
  close(score[4].targetHz, 393.777, 0.01);

  assert.equal(score[5].label, "E4");
  assert.equal(score[5].degree, 6);
  close(score[5].targetHz, 328.148, 0.01);
  assert.equal(score[6].degree, 5);
  close(score[6].targetHz, 295.333, 0.01);
  assert.equal(score[7].degree, 4);
  close(score[7].targetHz, 262.518, 0.01);

  // 同一个音名 E4，换调前后的可用目标频率确实不同（约 15.6 音分）。
  const sameNameShift = 1200 * Math.log2(score[2].targetHz / score[5].targetHz);
  close(sameNameShift, 15.64, 0.05);

  // 切回平均律：整句目标与基线逐拍一致。
  const equal = makeTonalScore(willow, 442, { mode: "equal", changeBeat: 4, tonic: 7 });
  assert.ok(equal.every((beat, i) => beat.targetHz === baseline[i].targetHz));
  assert.ok(equal.filter(beat => beat.midi !== null).every(beat => beat.targetKind === "equal"));

  assert.deepEqual(normalizeTonality({ mode: "just", changeBeat: 99, tonic: 7 }, 8),
    { mode: "just", changeBeat: null, tonic: 7 });
  assert.deepEqual(normalizeTonality({ mode: "weird", changeBeat: -1, tonic: 12 }, 8),
    { mode: "equal", changeBeat: null, tonic: 0 });
});

test("音级无法确定的实唱拍标记无目标、不参与判分，但覆盖统计与复听保留", () => {
  const chromaPhrase = {
    id: "chroma", name: "变化音句", bpm: 100, meter: 4,
    notes: [60, 67, 61, 62],
    takes: [{ id: "chroma-one", name: "第一遍", recordedA4: 440, offsets: [0, 0, 0, 0] }],
  };
  const plan = { mode: "just", changeBeat: 1, tonic: 7 }; // G 调，第 3 拍 C♯4 不在调内
  const score = makeTonalScore(chromaPhrase, 440, plan);
  assert.equal(score[2].midi, 61);
  assert.equal(score[2].targetHz, null);
  assert.equal(score[2].targetKind, "unresolved");
  assert.equal(score[2].targetAvailable, false);

  const { beats } = gradeTake(takeSignal(chromaPhrase, chromaPhrase.takes[0]), score);
  assert.equal(beats[2].status, "no-target");
  assert.equal(beats[2].cents, null);
  assert.ok(beats[2].coverage > 0.5, "实唱帧仍应被测量覆盖");
  assert.equal(beats[1].status, "voiced");
  assert.deepEqual(summarize(beats), { within: 3, measured: 3, expected: 3 });

  // 无目标拍的目标试听不合成音高（无点击时整拍静音），带节拍时仍有节拍声。
  const guide = scoreSignal(score, false);
  const start = Math.round(score[2].start * sampleRate);
  const end = Math.round(score[2].end * sampleRate);
  assert.ok(guide.pcm.slice(start, end).every(value => value === 0));
  const withClicks = scoreSignal(score, true);
  assert.ok(withClicks.pcm.slice(start, start + 640).some(value => Math.abs(value) > 0.15));

  // 复听选中拍使用原始录音区间，与目标是否存在无关：区间仍是该拍的左闭右开秒轴。
  assert.equal(score[2].start, 1.2);
  assert.ok(Math.abs(score[2].end - 1.8) < 1e-9);
});

test("改用纯律目标后，逐拍音分相对平均律判分整体平移为音级律制差", () => {
  const signal = takeSignal(willow, firstTake);
  const etBeats = gradeTake(signal, makeScore(willow, 442)).beats;
  const justBeats = gradeTake(signal, makeTonalScore(willow, 442, WILLOW_JUST)).beats;

  // 第 6 拍 E4：G 调 6 级纯律目标比平均律低约 15.64¢，判分相应抬高同样差值。
  close(justBeats[5].cents - etBeats[5].cents, 15.64, 0.02);
  // 第 7 拍 D4（5 级目标高约 1.96¢ → 判分低 1.96）；第 8 拍 C4（4 级目标低约 1.96¢ → 判分高 1.96）。
  close(justBeats[6].cents - etBeats[6].cents, -1.96, 0.02);
  close(justBeats[7].cents - etBeats[7].cents, 1.96, 0.02);
  // 换调点 G 是新调 1 级，目标与平均律重合（锚点同为实测 A4）。
  close(justBeats[4].cents - etBeats[4].cents, 0, 0.02);
  // 换调之前的拍判分完全不变。
  for (const i of [0, 1, 2]) assert.equal(justBeats[i].cents, etBeats[i].cents);

  // 切回平均律重判：每拍音分与基线完全一致，判分与目标试听一起恢复。
  const restored = gradeTake(
    signal, makeTonalScore(willow, 442, { mode: "equal", changeBeat: 4, tonic: 7 }),
  ).beats;
  restored.forEach((beat, i) => assert.equal(beat.cents, etBeats[i].cents));
});

test("方案说明包含律制、换调拍、新主音与实测 A4", () => {
  const justText = describeTonality(WILLOW_JUST, willow, 442.3);
  assert.match(justText, /纯律/u);
  assert.match(justText, /第 5 拍/u);
  assert.match(justText, /G 大调/u);
  assert.match(justText, /442\.30 Hz/u);
  assert.match(justText, /切回平均律/u);
  const equalText = describeTonality({ mode: "equal", changeBeat: 4, tonic: 7 }, willow, 440);
  assert.match(equalText, /平均律/u);
  assert.match(equalText, /440\.00 Hz/u);
});

test("保存记录携带调式方案并可往返，CSV 列结构与既有行格式保持兼容", () => {
  const map = new Map();
  const storage = { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value) };
  const reference = { hz: 442, backgroundId: "room", frames: 57 };
  const beats = gradeTake(takeSignal(willow, firstTake), makeTonalScore(willow, 442, WILLOW_JUST)).beats;
  const record = captureReview(
    { phrase: willow, take: firstTake, reference, focusBeat: 1, beats, tonality: WILLOW_JUST },
    "tonal-one", 1234,
  );
  saveReview(storage, record);
  const [saved] = readJournal(storage);
  assert.deepEqual(saved.tonality, WILLOW_JUST);
  assert.equal(saved.beats[5].targetKind, "just");
  close(saved.beats[5].targetHz, 328.148, 0.01);

  const rows = reviewCsv(saved).trimEnd().split("\r\n");
  assert.equal(rows.length, 9);
  assert.equal(rows[0].split(",").length, 13);
  assert.equal(rows.every(row => row.split(",").length === 13), true);
  // 第 2 拍在换调之前，行格式与基线测试锁定的正则一致（focus=1 → yes）。
  assert.match(rows[2], /^willow,willow-first,442\.000,2,1,2,0\.6000,1\.2000,.*,-\d+\.\d,voiced,yes$/);
  assert.match(rows[4], /,,0\.000,,rest,$/);
});

test("换调点为第 1 拍或落在休止拍时，分段标记与曲线分界仍对准换调拍", () => {
  // 换调点就是第 1 拍（index 0）：首个 after 段必须是 0，曲线不会因 >0 守卫漏掉标注。
  const first = makeTonalScore(willow, 440, { mode: "just", changeBeat: 0, tonic: 7 });
  assert.equal(first.findIndex(beat => beat.segment === "after"), 0);
  assert.equal(first[0].segment, "after");

  // 柳枝第 4 拍（index 3，1.80–2.40 s）是休止；换调点选在该休止拍时，
  // 休止拍本身也要带 after 段，曲线分界画在 1.80 s 而不是下一个发声拍的 2.40 s。
  const onRest = makeTonalScore(willow, 440, { mode: "just", changeBeat: 3, tonic: 7 });
  assert.equal(onRest[3].targetKind, "rest");
  assert.equal(onRest[3].segment, "after");
  assert.equal(onRest.findIndex(beat => beat.segment === "after"), 3);
  assert.equal(onRest[4].segment, "after");
  assert.equal(onRest[0].segment, "before");

  // 平均律下没有 after 段，曲线保持基线，不绘制换调标注。
  const equal = makeTonalScore(willow, 440, { mode: "equal", changeBeat: 3, tonic: 7 });
  assert.equal(equal.findIndex(beat => beat.segment === "after"), -1);
  assert.equal(equal[3].segment, null);

  // 被篡改/损坏的纯律方案（换调拍类型错误、主音越界）归一化为 null 换调拍后，
  // 说明文案必须给出明确降级提示，而不是伪装成平均律说明。
  const degraded = describeTonality({ mode: "just", changeBeat: "zzz", tonic: 99 }, willow, 442);
  assert.match(degraded, /换调拍无效/u);
  assert.doesNotMatch(degraded, /^平均律模式/u);
});
