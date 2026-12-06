import { makeScore, noteLabel, targetFrequency } from "./phrases.mjs";

// 句中换主音：全曲只允许一个换调点。
// 平均律模式与基线完全一致；纯律模式下，只有换调拍（含该拍）之后的拍
// 改用「新调自然大调」的纯律目标，换调之前的拍仍沿用实测 A4 的平均律目标。
// 所有绝对频率都锚定在实测 A4（referenceHz）上，换主音不另设基准。

export const TUNING_EQUAL = "equal";
export const TUNING_JUST = "just";
export const TUNING_MODES = Object.freeze({
  [TUNING_EQUAL]: "平均律",
  [TUNING_JUST]: "纯律",
});

// 自然大调七个音级相对主音的纯律频率比（1 级 … 7 级）。
export const JUST_MAJOR_RATIOS = Object.freeze([1, 9 / 8, 5 / 4, 4 / 3, 3 / 2, 5 / 3, 15 / 8]);
// 各音级在同一八度内相对主音的半音偏移。
export const MAJOR_DEGREE_SEMITONES = Object.freeze([0, 2, 4, 5, 7, 9, 11]);

const DEGREE_INDEX_BY_PITCH_CLASS = new Map(
  MAJOR_DEGREE_SEMITONES.map((semitones, degreeIndex) => [semitones, degreeIndex]),
);

export const TONIC_NAMES = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"];

export function tonicName(tonicPc) {
  return Number.isInteger(tonicPc) && tonicPc >= 0 && tonicPc <= 11 ? TONIC_NAMES[tonicPc] : "C";
}

export function isTonicPitchClass(value) {
  return Number.isInteger(value) && value >= 0 && value <= 11;
}

// 按「绝对主音 MIDI」计算纯律目标，保留八度距离，便于测试八度等价性。
// 音名不在该调自然大调音阶中（变化音、音级无法确定）时返回 null。
export function justTargetAt(midi, tonicMidi, referenceHz) {
  if (!Number.isInteger(midi) || !Number.isInteger(tonicMidi) ||
    !Number.isFinite(referenceHz) || referenceHz <= 0) {
    return null;
  }
  const distance = midi - tonicMidi;
  const pitchClass = ((distance % 12) + 12) % 12;
  const degreeIndex = DEGREE_INDEX_BY_PITCH_CLASS.get(pitchClass);
  if (degreeIndex === undefined) return null;
  const octaveShift = Math.floor(distance / 12);
  const ratio = JUST_MAJOR_RATIOS[degreeIndex] * 2 ** octaveShift;
  return {
    hz: targetFrequency(tonicMidi, referenceHz) * ratio,
    degree: degreeIndex + 1,
    ratio,
    distanceSemitones: distance,
  };
}

// 主音以音名（音级 0–11）给出；内部用 C4–B4 作为锚定八度。
// 由于八度位移会同步折算，主音选哪个八度不影响任何拍的目标频率。
export function justTarget(midi, tonicPc, referenceHz) {
  if (!isTonicPitchClass(tonicPc)) return null;
  return justTargetAt(midi, 60 + tonicPc, referenceHz);
}

// 每个乐句的默认换调点：第二小节第一拍；新主音默认取该拍所写的音名。
// 这样打开纯律时即得到「句中在第二小节换主音」的可唱场景。
export function defaultTonalityFor(phrase) {
  const beatCount = phrase?.notes?.length ?? 0;
  const changeBeat = Math.max(0, Math.min(phrase?.meter ?? 4, beatCount - 1));
  const midi = phrase.notes?.[changeBeat];
  return {
    mode: TUNING_EQUAL,
    changeBeat,
    tonic: Number.isInteger(midi) ? ((midi % 12) + 12) % 12 : 0,
  };
}

// 校验并归一化界面/记录里的调式方案；越界的换调拍视为未设置。
export function normalizeTonality(input = {}, beatCount = 0) {
  const mode = input?.mode === TUNING_JUST ? TUNING_JUST : TUNING_EQUAL;
  const tonic = isTonicPitchClass(input?.tonic) ? input.tonic : 0;
  const changeBeat = Number.isInteger(input?.changeBeat) &&
    input.changeBeat >= 0 && input.changeBeat < beatCount
    ? input.changeBeat
    : null;
  return { mode, tonic, changeBeat };
}

// 在基线 makeScore（平均律、实测 A4）之上施加句中换主音规则，
// 返回带 targetKind / degree / segment / tonic 的逐拍目标。
export function makeTonalScore(phrase, referenceHz, tonality) {
  const score = makeScore(phrase, referenceHz);
  const plan = normalizeTonality(tonality, score.length);
  return score.map(beat => {
    if (beat.midi === null) {
      // 休止拍没有目标音；若休止拍本身就是换调点或位于换调之后，仍归入 after 段，
      // 使曲线分界与「换调拍」选择对齐（分界画在该休止拍起点，而非下一个发声拍）。
      const segment = plan.mode === TUNING_JUST && plan.changeBeat !== null
        ? (beat.index >= plan.changeBeat ? "after" : "before")
        : null;
      return { ...beat, targetKind: "rest", targetAvailable: false, degree: null, segment, tonic: null };
    }
    // 平均律模式，或纯律方案尚未选定换调拍：整句保持平均律目标。
    if (plan.mode === TUNING_EQUAL || plan.changeBeat === null || beat.index < plan.changeBeat) {
      return {
        ...beat,
        targetKind: "equal",
        targetAvailable: true,
        degree: null,
        segment: plan.mode === TUNING_JUST ? "before" : "all",
        tonic: null,
      };
    }
    const resolved = justTarget(beat.midi, plan.tonic, referenceHz);
    if (!resolved) {
      // 该拍是实唱音，但音级不能在当前调确定：没有可用目标，
      // targetHz 留空，判分跳过，实唱录音仍可复听。
      return {
        ...beat,
        targetHz: null,
        targetKind: "unresolved",
        targetAvailable: false,
        degree: null,
        segment: "after",
        tonic: plan.tonic,
      };
    }
    return {
      ...beat,
      targetHz: resolved.hz,
      targetKind: "just",
      targetAvailable: true,
      degree: resolved.degree,
      justRatio: resolved.ratio,
      segment: "after",
      tonic: plan.tonic,
    };
  });
}

// 供界面与测试使用的一句话方案描述。
export function describeTonality(tonality, phrase, referenceHz) {
  const plan = normalizeTonality(tonality, phrase?.notes?.length ?? 0);
  const a4 = Number.isFinite(referenceHz) ? referenceHz.toFixed(2) : "440.00";
  if (plan.mode === TUNING_EQUAL) {
    return "平均律模式：每一拍都按实测 A4 " + a4 + " Hz 的十二平均律目标逐拍判分，目标试听同为平均律。";
  }
  if (plan.changeBeat === null) {
    // 仅可能来自被篡改或损坏的本机方案：不伪装成平均律说明，明确提示降级与恢复路径。
    return "纯律方案的换调拍无效，无法重建换调目标；已保存的逐拍结果按记录原样展示，可点「回到练习台」重新选择换调拍与新主音。";
  }
  const change = makeTonalScore(phrase, referenceHz, plan)[plan.changeBeat];
  const changeName = change ? noteLabel(change.midi) : "?";
  return "第 " + (plan.changeBeat + 1) + " 拍（" + (change?.bar ?? 1) + "." + (change?.number ?? 1) +
    " · " + changeName + "）起换主音为 " + tonicName(plan.tonic) +
    "；换调后的拍改用 " + tonicName(plan.tonic) + " 大调纯律目标，A4 仍沿用实测 " + a4 +
    " Hz。音名不属于该调自然音阶的拍没有可用目标，但仍可复听实唱；切回平均律即恢复逐拍判分与目标试听。";
}
