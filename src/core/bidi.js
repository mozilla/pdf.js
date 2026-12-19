/* Copyright 2012 Mozilla Foundation
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {
  ArabicJoiningRanges,
  BidiClassRanges,
  BidiMirroringPairs,
} from "./bidi_tables.js";
import { reverseRange } from "./core_utils.js";

// Implements a subset of the Unicode Bidirectional Algorithm (UBA).
// Specification: https://www.unicode.org/reports/tr9/tr9-48.html

// The first class, L, is the default and has no ranges.
const BidiClasses = Object.keys(BidiClassRanges);

// Class indices for the BMP and sorted ranges for the other planes, built on
// first use.
let bmpClasses = null;
let astralRanges = null;
let mirroredChars = null;

function initBidiClasses() {
  bmpClasses = new Uint8Array(0x10000);
  const astral = [];
  for (let i = 1, ii = BidiClasses.length; i < ii; i++) {
    const ranges = BidiClassRanges[BidiClasses[i]];
    for (let j = 0, jj = ranges.length; j < jj; j += 2) {
      const start = ranges[j],
        end = ranges[j + 1];
      if (start <= 0xffff) {
        bmpClasses.fill(i, start, Math.min(end, 0xffff) + 1);
      }
      if (end > 0xffff) {
        astral.push([Math.max(start, 0x10000), end, i]);
      }
    }
  }
  astral.sort((x, y) => x[0] - y[0]);
  astralRanges = astral;
}

function getMirroredChar(char) {
  if (!mirroredChars) {
    mirroredChars = new Map();
    for (let i = 0, ii = BidiMirroringPairs.length; i < ii; i += 2) {
      const a = String.fromCodePoint(BidiMirroringPairs[i]),
        b = String.fromCodePoint(BidiMirroringPairs[i + 1]);
      mirroredChars.set(a, b).set(b, a);
    }
  }
  return mirroredChars.get(char);
}

function getBidiClass(cp) {
  if (cp <= 0xffff) {
    return BidiClasses[bmpClasses[cp]];
  }
  let lo = 0,
    hi = astralRanges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [start, end, cls] = astralRanges[mid];
    if (cp < start) {
      hi = mid - 1;
    } else if (cp > end) {
      lo = mid + 1;
    } else {
      return BidiClasses[cls];
    }
  }
  return "L";
}

function isRtlClass(charType) {
  return isStrongRtlType(charType) || charType === "AN";
}

function isStrongRtlType(type) {
  return type === "R" || type === "AL";
}

function getCodePointClass(codePoint) {
  if (!bmpClasses) {
    initBidiClasses();
  }
  return getBidiClass(codePoint);
}

function isRtlCodePoint(codePoint) {
  return isRtlClass(getCodePointClass(codePoint));
}

function isStrongLtrCodePoint(codePoint) {
  return getCodePointClass(codePoint) === "L";
}

function isLtrOrNumber(type) {
  return type === "L" || type === "EN" || type === "AN";
}

function isLtrMarkBase(codePoint) {
  return isLtrOrNumber(getCodePointClass(codePoint));
}

// The contextual forms applied by the browser's Arabic shaper.
const JoiningForm = {
  NONE: 0,
  ISOLATED: 1,
  INITIAL: 2,
  MEDIAL: 3,
  FINAL: 4,
};

const TRANSPARENT_REGEXP = /[\p{Mn}\p{Me}\p{Cf}]/u;

let joiningTypes = null;

function getJoiningType(codePoint) {
  if (!joiningTypes) {
    joiningTypes = new Map();
    for (const [type, ranges] of Object.entries(ArabicJoiningRanges)) {
      for (let i = 0, ii = ranges.length; i < ii; i += 2) {
        for (let cp = ranges[i]; cp <= ranges[i + 1]; cp++) {
          joiningTypes.set(cp, type);
        }
      }
    }
  }
  return (
    joiningTypes.get(codePoint) ??
    (TRANSPARENT_REGEXP.test(String.fromCodePoint(codePoint)) ? "T" : "U")
  );
}

/**
 * @param {number[]} codePoints - In logical order.
 * @returns {Uint8Array} The `JoiningForm` of each code point.
 */
function getJoiningForms(codePoints) {
  const forms = new Uint8Array(codePoints.length);
  let previous = -1,
    joinsNext = false;
  for (let i = 0, ii = codePoints.length; i < ii; i++) {
    const type = getJoiningType(codePoints[i]);
    if (type === "T") {
      continue;
    }
    const joined = joinsNext && type !== "U";
    if (type === "D" || type === "R") {
      forms[i] = joined ? JoiningForm.FINAL : JoiningForm.ISOLATED;
    }
    if (joined && forms[previous]) {
      forms[previous] =
        forms[previous] === JoiningForm.FINAL
          ? JoiningForm.MEDIAL
          : JoiningForm.INITIAL;
    }
    previous = i;
    joinsNext = type === "D" || type === "C";
  }
  return forms;
}

function isRtlGlyph(text) {
  const first = text.codePointAt(0);
  if (
    first < 0x80 ||
    !isStrongRtlType(getCodePointClass(first)) ||
    !/^\p{L}[\p{L}\p{M}]*$/u.test(text)
  ) {
    return false;
  }
  const firstLength = first > 0xffff ? 2 : 1;
  if (text.length === firstLength) {
    return true;
  }
  for (const char of text.slice(firstLength)) {
    const type = getCodePointClass(char.codePointAt(0));
    if (!isStrongRtlType(type) && !/\p{M}/u.test(char)) {
      return false;
    }
  }
  return true;
}

function isOdd(i) {
  return (i & 1) !== 0;
}

function isEven(i) {
  return (i & 1) === 0;
}

function findUnequal(arr, start, value, end = arr.length) {
  for (let j = start; j < end; ++j) {
    if (arr[j] !== value) {
      return j;
    }
  }
  return end;
}

function mirrorCharacters(levels, start, end) {
  let changed = false;
  for (let i = start; i < end; ++i) {
    if (!isOdd(levels[i])) {
      continue;
    }
    const mirrored = getMirroredChar(chars[i]);
    if (mirrored) {
      chars[i] = mirrored;
      changed = true;
    }
  }
  return changed;
}

// These are used in bidi(), which is called frequently. We re-use them on
// each call to avoid unnecessary allocations.
const chars = [];
const charTypes = [];
const glyphTexts = [];

/**
 * @param {string|Array<string|{unicode: string, isUnicodeVisual: boolean}>}
 *   text - Text to reorder, or glyphs in visual order. Each glyph's text is
 *   kept intact if all its characters resolve to the same bidi level. A string
 *   is mirrored as visual text, a glyph only with `isUnicodeVisual`.
 * @param {number} startLevel - The paragraph level, or -1 to infer it.
 * @param {boolean} vertical - Whether the text runs from top to bottom.
 * @param {object} [options]
 * @param {Function} [options.onMirror] - Receives a mirrored glyph and its
 *   updated Unicode text.
 * @param {boolean} [options.returnPositions] - Return visual positions by code
 *   point, or null if no reordering is needed.
 * @param {boolean} [options.returnMixedTypes] - Include visual bidi classes
 *   when a run contains both RTL text and LTR text or numbers.
 * @param {boolean} [options.rtlOverride] - Classify each character as RTL.
 */
function bidi(
  text,
  startLevel = -1,
  vertical = false,
  {
    onMirror = null,
    returnPositions = false,
    returnMixedTypes = false,
    rtlOverride = false,
  } = {}
) {
  const glyphs = Array.isArray(text) ? text : null;
  let str = text;
  if (glyphs) {
    const ii = glyphs.length;
    glyphTexts.length = ii;
    for (let i = 0; i < ii; i++) {
      glyphTexts[i] = glyphs[i].unicode ?? glyphs[i];
    }
    str = glyphTexts.join("");
  }
  const strLength = str.length;
  // ASCII can only be reordered with an explicit RTL base or override.
  if (
    vertical ||
    !strLength ||
    (startLevel !== 1 && !rtlOverride && /^\p{ASCII}+$/u.test(str))
  ) {
    return returnPositions ? null : { str, dir: vertical ? "ttb" : "ltr" };
  }

  // Get types and fill arrays
  chars.length = strLength;
  charTypes.length = strLength;
  let numBidi = 0;
  let numChars = strLength;

  if (!bmpClasses) {
    initBidiClasses();
  }
  for (let i = 0; i < strLength; ++i) {
    const charCode = str.codePointAt(i);
    const charType = rtlOverride ? "R" : getBidiClass(charCode);
    if (isRtlClass(charType)) {
      numBidi++;
    }
    charTypes[i] = charType;
    if (charCode > 0xffff) {
      // Keep the surrogate pair together, the empty slot preserves indices.
      chars[i] = str.slice(i, i + 2);
      chars[++i] = "";
      charTypes[i] = charType;
      numChars--;
    } else {
      chars[i] = str.charAt(i);
    }
  }

  // An RTL paragraph still mirrors and reverses neutral text.
  if (numBidi === 0 && startLevel !== 1) {
    return returnPositions ? null : { str, dir: "ltr" };
  }

  const mixed =
    returnMixedTypes && glyphs && numBidi && !rtlOverride
      ? getMixedGlyphTypes()
      : null;
  const contextual = mixed?.bidiContext.hasRTL ?? false;
  if (startLevel === -1) {
    // In visual text, RTL letters can set the direction even when most
    // characters are neutral.
    startLevel = contextual
      ? getLineBaseLevel(mixed.bidiContext)
      : Number(
          numChars <= 4 ||
            numBidi / numChars >= 0.3 ||
            (glyphs &&
              !charTypes.includes("L") &&
              charTypes.some(isStrongRtlType))
        );
  }
  const levels = resolveLevels(charTypes, startLevel, contextual);
  if (glyphs) {
    let pos = 0;
    for (const glyph of glyphs) {
      const { unicode = glyph, isUnicodeVisual } = glyph;
      const end = pos + unicode.length;
      if (
        unicode.length > 1 &&
        findUnequal(levels, pos + 1, levels[pos], end) === end
      ) {
        // Store the whole glyph in one slot. Empty strings in the remaining
        // slots preserve the indices used by the character levels.
        chars[pos] = unicode;
        chars.fill("", pos + 1, end);
      }
      // Undo L4 for the glyphs whose Unicode is the shape's character.
      if (isUnicodeVisual && mirrorCharacters(levels, pos, end) && onMirror) {
        onMirror(glyph, chars.slice(pos, end).join(""));
      }
      pos = end;
    }
  } else if (!returnPositions) {
    mirrorCharacters(levels, 0, strLength);
  }

  let numPositions = 0;
  if (returnPositions) {
    // Reorder the code point indices instead of the characters. Empty slots
    // belong to the trailing surrogates of supplementary code points.
    for (let i = 0; i < strLength; i++) {
      chars[i] = chars[i] ? numPositions++ : -1;
    }
  }
  reorderByLevel(chars, levels);

  if (!returnPositions) {
    const result = {
      str: chars.join(""),
      dir: startLevel === 0 ? "ltr" : "rtl",
    };
    if (mixed) {
      result.mixed = mixed;
    }
    return result;
  }
  const positions = new Array(numPositions);
  let position = 0;
  for (const logicalIndex of chars) {
    if (logicalIndex !== -1) {
      positions[logicalIndex] = position++;
    }
  }
  return positions;
}

// A visual run can contain both directions, including a number beside RTL
// text. Keep the classes in visual order for the line-level resolution.
function getMixedGlyphTypes() {
  if (!charTypes.some(isStrongRtlType) || !charTypes.some(isLtrOrNumber)) {
    return null;
  }
  let pos = 0;
  const types = glyphTexts.map(text => {
    const type = charTypes[pos];
    pos += text.length;
    return type === "AL" ? "R" : type;
  });
  return {
    types,
    bidiContext: {
      firstStrong: types.find(isStrongBidiType),
      lastStrong: types.findLast(isStrongBidiType),
      hasRTL: types.includes("R"),
    },
  };
}

function resolveLevels(types, startLevel, keepEuropeanNumbers = false) {
  const strLength = types.length;
  const levels = new Array(strLength).fill(startLevel);
  let i;

  /*
   X1-X10: skip most of this, since we are NOT doing the embeddings.
   */
  const e = isOdd(startLevel) ? "R" : "L";
  const sor = e;
  const eor = sor;

  /*
   W1. Examine each non-spacing mark (NSM) in the level run, and change the
   type of the NSM to the type of the previous character. If the NSM is at the
   start of the level run, it will get the type of sor.
   */
  let lastType = sor;
  for (i = 0; i < strLength; ++i) {
    if (types[i] === "NSM") {
      types[i] = lastType;
    } else {
      lastType = types[i];
    }
  }

  // W2 and W3. Fold AL into R, retaining the last strong type for W2. Text
  // extraction keeps European numbers consistent across font boundaries.
  lastType = sor;
  let t;
  for (i = 0; i < strLength; ++i) {
    t = types[i];
    if (t === "AL") {
      lastType = keepEuropeanNumbers ? "R" : "AL";
      types[i] = "R";
    } else if (t === "R" || t === "L") {
      lastType = t;
    } else if (t === "EN" && lastType === "AL") {
      types[i] = "AN";
    }
  }

  /*
   W4. A single European separator between two European numbers changes to a
   European number. A single common separator between two numbers of the same
   type changes to that type:
   */
  for (i = 1; i < strLength - 1; ++i) {
    if (types[i] === "ES" && types[i - 1] === "EN" && types[i + 1] === "EN") {
      types[i] = "EN";
    }
    if (
      types[i] === "CS" &&
      (types[i - 1] === "EN" || types[i - 1] === "AN") &&
      types[i + 1] === types[i - 1]
    ) {
      types[i] = types[i - 1];
    }
  }

  /*
   W5. A sequence of European terminators adjacent to European numbers changes
   to all European numbers:
   */
  for (i = 0; i < strLength; ++i) {
    if (types[i] === "EN") {
      // do before
      for (let j = i - 1; j >= 0; --j) {
        if (types[j] !== "ET") {
          break;
        }
        types[j] = "EN";
      }
      // do after
      for (let j = i + 1; j < strLength; ++j) {
        if (types[j] !== "ET") {
          break;
        }
        types[j] = "EN";
      }
    }
  }

  /*
   W6. Otherwise, separators and terminators change to Other Neutral:
   */
  for (i = 0; i < strLength; ++i) {
    t = types[i];
    if (t === "WS" || t === "ES" || t === "ET" || t === "CS") {
      types[i] = "ON";
    }
  }

  /*
   W7. Search backwards from each instance of a European number until the
   first strong type (R, L, or sor) is found. If an L is found,  then change
   the type of the European number to L.
   */
  lastType = sor;
  for (i = 0; i < strLength; ++i) {
    t = types[i];
    if (t === "EN") {
      types[i] = lastType === "L" ? "L" : "EN";
    } else if (t === "R" || t === "L") {
      lastType = t;
    }
  }

  /*
   N1. A sequence of neutrals takes the direction of the surrounding strong
   text if the text on both sides has the same direction. European and Arabic
   numbers are treated as though they were R. Start-of-level-run (sor) and
   end-of-level-run (eor) are used at level run boundaries.
   See https://www.unicode.org/reports/tr9/tr9-48.html#N1
   */
  for (i = 0; i < strLength; ++i) {
    if (types[i] === "ON") {
      const end = findUnequal(types, i + 1, "ON");

      // Scan left past non-strong types to find the nearest strong context
      // (L, R, EN, or AN), falling back to sor at the level-run boundary.
      let before = sor;
      for (let j = i - 1; j >= 0; j--) {
        const tt = types[j];
        if (tt === "L") {
          before = "L";
          break;
        }
        if (tt === "R" || tt === "EN" || tt === "AN") {
          before = "R";
          break;
        }
      }

      // Scan right past non-strong types to find the nearest strong context,
      // falling back to eor at the level-run boundary.
      let after = eor;
      for (let j = end; j < strLength; j++) {
        const tt = types[j];
        if (tt === "L") {
          after = "L";
          break;
        }
        if (tt === "R" || tt === "EN" || tt === "AN") {
          after = "R";
          break;
        }
      }

      if (before === after) {
        types.fill(before, i, end);
      }
      i = end - 1; // reset to end (-1 so next iteration is ok)
    }
  }

  /*
   N2. Any remaining neutrals take the embedding direction.
   */
  for (i = 0; i < strLength; ++i) {
    if (types[i] === "ON") {
      types[i] = e;
    }
  }

  /*
   I1. For all characters with an even (left-to-right) embedding direction,
   those of type R go up one level and those of type AN or EN go up two
   levels.
   I2. For all characters with an odd (right-to-left) embedding direction,
   those of type L, EN or AN go up one level.
   */
  for (i = 0; i < strLength; ++i) {
    t = types[i];
    if (isEven(levels[i])) {
      if (t === "R") {
        levels[i] += 1;
      } else if (t === "AN" || t === "EN") {
        levels[i] += 2;
      }
    } else if (/* isOdd && */ t === "L" || t === "AN" || t === "EN") {
      levels[i] += 1;
    }
  }

  return levels;
}

// L2. Reverse contiguous sequences at successively lower embedding levels.
// Each input is a single line, with line breaks handled by the caller.
function reorderByLevel(values, levels) {
  let highestLevel = -1;
  let lowestOddLevel = Infinity;
  for (let i = 0, ii = levels.length; i < ii; ++i) {
    const level = levels[i];
    highestLevel = Math.max(highestLevel, level);
    if (isOdd(level) && level < lowestOddLevel) {
      lowestOddLevel = level;
    }
  }

  for (let level = highestLevel; level >= lowestOddLevel; --level) {
    let start = -1;
    for (let i = 0, ii = levels.length; i <= ii; ++i) {
      if (i === ii || levels[i] < level) {
        if (start >= 0) {
          reverseRange(values, start, i);
          start = -1;
        }
      } else if (start < 0) {
        start = i;
      }
    }
  }
}

// The visual position of each code point of a text in logical order.
function getVisualPositions(text) {
  // Same base direction as the text layer span.
  const startLevel = getLogicalDirection(text) === "rtl" ? 1 : 0;
  return bidi(text, startLevel, false, { returnPositions: true });
}

// The direction of a text in logical order, from its first strong character.
function getLogicalDirection(text) {
  for (const char of text) {
    switch (getCodePointClass(char.codePointAt(0))) {
      case "R":
      case "AL":
        return "rtl";
      case "L":
        return "ltr";
    }
  }
  return "ltr";
}

// A run containing letters already has a resolved direction. Digits and
// punctuation alone depend on the surrounding runs, even across font changes.
function getRunBidiType({ str, dir }, distinguishMixed = false) {
  let firstType,
    numberType,
    fallbackStrongType,
    mixed = false;
  const preferredStrongType = dir === "rtl" ? "R" : "L";
  for (const char of str) {
    const type = getCodePointClass(char.codePointAt(0));
    if (type === "L" || isStrongRtlType(type)) {
      // At run boundaries AL acts as R: a font change must keep a number
      // and its terminator together (e.g. 12.50% after Arabic text).
      const strongType = type === "L" ? "L" : "R";
      if (strongType === preferredStrongType) {
        return strongType;
      }
      fallbackStrongType = strongType;
    }
    if (type === "AN" || type === "EN") {
      numberType ??= type;
    }
    firstType ??= type;
    mixed ||= firstType !== type;
  }
  if (fallbackStrongType) {
    return fallbackStrongType;
  }
  if (mixed) {
    return distinguishMixed ? null : (numberType ?? "ON");
  }
  // W4 only joins two numbers across a single separator.
  return str.length > 1 && (firstType === "ES" || firstType === "CS")
    ? "ON"
    : (firstType ?? "ON");
}

function isStrongBidiType(type) {
  return type === "L" || type === "R";
}

function getGlyphBidiType(glyph) {
  const type = getCodePointClass((glyph.unicode ?? glyph).codePointAt(0));
  return type === "AL" ? "R" : type;
}

// Weak or neutral glyphs at the edges can resolve with neighboring runs.
function hasBidiBoundaryTypes(parts, type) {
  return (
    getGlyphBidiType(parts[0]) !== type ||
    getGlyphBidiType(parts.at(-1)) !== type
  );
}

function shouldResolveGroupChildren(run) {
  return run.group && (!run.begin.id || !isStrongBidiType(run.type));
}

function getBidiRunContext(runs) {
  let firstStrong,
    lastStrong,
    hasRTL = false;
  for (const run of runs) {
    const { bidiContext } = run;
    if (bidiContext && (!run.group || shouldResolveGroupChildren(run))) {
      firstStrong ??= bidiContext.firstStrong;
      lastStrong = bidiContext.lastStrong ?? lastStrong;
      hasRTL ||= bidiContext.hasRTL;
    } else if (isStrongBidiType(run.type)) {
      firstStrong ??= run.type;
      lastStrong = run.type;
      hasRTL ||= run.type === "R";
    }
  }
  return { firstStrong, lastStrong, hasRTL };
}

function getLineBaseLevel({ firstStrong, lastStrong }) {
  // When the outermost strong runs agree, they establish the baseline's
  // direction. Mixed ends are ambiguous in visual order; use an LTR base.
  return firstStrong !== "L" && lastStrong !== "L" ? 1 : 0;
}

// Strong runs already have a reading order. Resolve weak glyphs in the
// context of the whole line, including through inline marked content. A run
// alone on its line is split by level only for fitting each part.
function reorderBidiRuns(runs, rtlBase = false, splitAlone = false) {
  const context = getBidiRunContext(runs);
  // A group alone on its line resolves its children in their own context.
  const single = runs.length === 1 && (!splitAlone || runs[0].group);
  if ((!context.hasRTL || single) && !rtlBase) {
    for (const run of runs) {
      run.group &&= reorderBidiRuns(run.group, run.rtlBase, splitAlone);
    }
    return runs;
  }
  charTypes.length = 0;
  function collectTypes(run) {
    if (run.bidiParts) {
      run.types ??= run.bidiParts.map(getGlyphBidiType);
    }
    if (run.types) {
      for (const type of run.types) {
        charTypes.push(type);
      }
    } else if (shouldResolveGroupChildren(run)) {
      run.sortOnBaseline?.();
      for (const child of run.group) {
        collectTypes(child);
      }
    } else {
      charTypes.push(run.type);
    }
  }
  for (const run of runs) {
    collectTypes(run);
  }
  const levels = resolveLevels(
    charTypes,
    rtlBase ? 1 : getLineBaseLevel(context),
    /* keepEuropeanNumbers = */ true
  );
  let pos = 0;

  function order(entries) {
    const ordered = [],
      entryLevels = [];
    let parents, parent;
    function append(entry, level) {
      if (!entry.group && !isStrongBidiType(entry.type)) {
        const rtl = isOdd(level);
        if (rtl) {
          entry.reverse?.();
        }
        entry.item.dir = rtl ? "rtl" : "ltr";
      }
      ordered.push(entry);
      entryLevels.push(level);
      if (parent) {
        (parents ??= new Map()).set(entry, parent);
      }
    }
    function visit(entry) {
      const start = pos;
      if (shouldResolveGroupChildren(entry)) {
        // Anonymous content can be interrupted by another font run in
        // reading order. Restore its markers around each contiguous part.
        if (!entry.begin.id) {
          const previous = parent;
          parent = { entry, previous };
          for (const child of entry.group) {
            visit(child);
          }
          parent = previous;
          return;
        }
        // Keep a structure-tree target together under its unique MCID.
        entry.group = order(entry.group);
        let level = levels[start];
        for (let i = start + 1; i < pos; i++) {
          level = Math.min(level, levels[i]);
        }
        append(entry, level);
        return;
      }
      pos += entry.types?.length ?? 1;
      const level = levels[start];
      if (entry.types && findUnequal(levels, start + 1, level, pos) < pos) {
        entry.split(levels, start, append);
      } else {
        append(entry, level);
      }
      entry.group &&= reorderBidiRuns(
        entry.group,
        entry.rtlBase || isOdd(level)
      );
    }
    for (const entry of entries) {
      visit(entry);
    }
    reorderByLevel(ordered, entryLevels);
    if (!parents) {
      return ordered;
    }
    const result = [];
    function getGroup(scope) {
      if (!scope) {
        return result;
      }
      const container = getGroup(scope.previous);
      const { begin, end } = scope.entry;
      if (container.at(-1)?.begin !== begin) {
        container.push({ begin, end, group: [] });
      }
      return container.at(-1).group;
    }
    for (const entry of ordered) {
      getGroup(parents.get(entry)).push(entry);
    }
    return result;
  }
  return order(runs);
}

// The direction of a space between two runs which aren't reordered together.
function getSpaceBidiDir(before, after) {
  return before !== "L" && after !== "L" && (before === "R" || after === "R")
    ? "rtl"
    : "ltr";
}

export {
  bidi,
  getBidiRunContext,
  getJoiningForms,
  getLogicalDirection,
  getMirroredChar,
  getRunBidiType,
  getSpaceBidiDir,
  getVisualPositions,
  hasBidiBoundaryTypes,
  isLtrMarkBase,
  isRtlCodePoint,
  isRtlGlyph,
  isStrongBidiType,
  isStrongLtrCodePoint,
  JoiningForm,
  reorderBidiRuns,
};
