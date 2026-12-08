/* Copyright 2026 Mozilla Foundation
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

// Generates src/core/bidi_tables.js from the Unicode Character Database:
//   node external/bidi/generate_bidi_tables.mjs [version]
// where version is e.g. 17.0.0 (default: latest).

import fs from "fs";

const version = process.argv[2] || "latest";
const UCD_URL =
  version === "latest"
    ? "https://www.unicode.org/Public/UCD/latest/ucd/"
    : `https://www.unicode.org/Public/${version}/ucd/`;

async function fetchUCD(path) {
  const response = await fetch(UCD_URL + path);
  if (!response.ok) {
    throw new Error(`Cannot fetch ${path}: ${response.status}`);
  }
  const text = await response.text();
  const name = path.split("/").pop().replace(".txt", "");
  const fileVersion = text.match(new RegExp(`^# ${name}-([\\d.]+)\\.txt`))[1];
  const entries = [];
  const defaults = [];
  const missingPrefix = "# @missing:";
  for (const line of text.split("\n")) {
    const isDefault = line.startsWith(missingPrefix);
    const start = isDefault ? missingPrefix.length : 0;
    const data = line.slice(start).split("#", 1)[0].trim();
    if (data) {
      (isDefault ? defaults : entries).push(data.split(";").map(s => s.trim()));
    }
  }
  return { fileVersion, entries, defaults };
}

function formatNumbers(numbers, indent) {
  const hex = n => "0x" + n.toString(16).padStart(4, "0");
  let body = "";
  let line = indent.slice(1);
  for (let i = 0; i < numbers.length; i += 2) {
    const item = ` ${hex(numbers[i])}, ${hex(numbers[i + 1])},`;
    if (line.length + item.length > 80) {
      body += line + "\n";
      line = indent.slice(1);
    }
    line += item;
  }
  return body + line + "\n";
}

function formatRanges(entries) {
  let output = "";
  for (const [type, ranges] of entries) {
    output += ranges.length
      ? `  ${type}: [\n${formatNumbers(ranges, "    ")}  ],\n`
      : `  ${type}: [],\n`;
  }
  return output;
}

function parseRange(range) {
  const [start, end = start] = range.split("..").map(s => parseInt(s, 16));
  return [start, end];
}

// Group inclusive [start, end] code point ranges by value, skipping `ignored`.
function getRanges(values, ignored) {
  const ranges = new Map();
  let start = 0;
  for (let cp = 1; cp <= values.length; cp++) {
    const value = values[start];
    // The end of the values closes the last range.
    if (cp < values.length && values[cp] === value) {
      continue;
    }
    if (value !== ignored) {
      if (!ranges.has(value)) {
        ranges.set(value, []);
      }
      ranges.get(value).push(start, cp - 1);
    }
    start = cp;
  }
  return ranges;
}

// Inclusive [start, end] ranges for each class, L, the default, being first.
function getClassRanges({ entries, defaults }) {
  const aliases = new Map([
    ["Left_To_Right", "L"],
    ["Right_To_Left", "R"],
    ["Arabic_Letter", "AL"],
    ["European_Terminator", "ET"],
  ]);
  const classes = new Array(0x110000).fill("L");
  // Later defaults override earlier defaults. Explicit entries take precedence.
  for (const [range, value] of [...defaults, ...entries]) {
    const [start, end] = parseRange(range);
    const cls = aliases.get(value) ?? value;
    if (cls.length > 3) {
      throw new Error(`Unknown bidi class alias: ${value}`);
    }
    classes.fill(cls, start, end + 1);
  }
  return new Map([["L", []], ...getRanges(classes, "L")]);
}

// The mirroring is symmetric, hence keep each pair once.
function getMirroringPairs({ entries }) {
  const mirrors = new Map(
    entries.map(([from, to]) => [parseInt(from, 16), parseInt(to, 16)])
  );
  const pairs = [];
  for (const [from, to] of mirrors) {
    if (mirrors.get(to) !== from) {
      throw new Error(`Asymmetric mirroring: ${from.toString(16)}`);
    }
    if (from < to) {
      pairs.push(from, to);
    }
  }
  return pairs;
}

// The browsers only shape the Arabic script with the Arabic shaper when the
// font has no script-specific features. Keep the joining types it can see
// which differ from the default: T for the marks and format characters, U
// for the other characters.
function getArabicJoiningRanges({ entries }) {
  const types = new Array(0x110000).fill("U");
  for (const [range, type] of entries) {
    const [start, end] = parseRange(range);
    types.fill(type, start, end + 1);
  }
  const visible = /[\p{sc=Arabic}\p{sc=Common}\p{sc=Inherited}]/u;
  const transparent = /[\p{Mn}\p{Me}\p{Cf}]/u;
  for (let cp = 0; cp < types.length; cp++) {
    const char = String.fromCodePoint(cp);
    const type = types[cp];
    if (!visible.test(char) || type === (transparent.test(char) ? "T" : "U")) {
      types[cp] = null;
    } else if (!/^[DRCU]$/.test(type)) {
      throw new Error(`Unexpected joining type ${type}: ${cp.toString(16)}`);
    }
  }
  return getRanges(types, null);
}

const [derivedBidiClass, bidiMirroring, derivedJoiningType] = await Promise.all(
  [
    fetchUCD("extracted/DerivedBidiClass.txt"),
    fetchUCD("BidiMirroring.txt"),
    fetchUCD("extracted/DerivedJoiningType.txt"),
  ]
);
const ucdVersion = derivedBidiClass.fileVersion;
if (
  bidiMirroring.fileVersion !== ucdVersion ||
  derivedJoiningType.fileVersion !== ucdVersion
) {
  throw new Error("Mismatched UCD versions.");
}

const classRanges = formatRanges(getClassRanges(derivedBidiClass));
const mirroringPairs = formatNumbers(getMirroringPairs(bidiMirroring), "  ");
const joiningRanges = formatRanges(getArabicJoiningRanges(derivedJoiningType));

const licenseHeader = fs.readFileSync(
  new URL("../../src/license_header.js", import.meta.url),
  "utf8"
);

const output = `${licenseHeader}
// Generated by external/bidi/generate_bidi_tables.mjs from the Unicode
// Character Database ${ucdVersion}.

// Inclusive [start, end] code point ranges for each bidi class, the first one,
// L, being the default (DerivedBidiClass.txt).
// prettier-ignore
const BidiClassRanges = {
${classRanges}};

// Pairs of mirrored code points (BidiMirroring.txt).
// prettier-ignore
const BidiMirroringPairs = [
${mirroringPairs}];

// Inclusive [start, end] code point ranges for each joining type of the
// Arabic script, U being the marks and format characters which aren't
// transparent (DerivedJoiningType.txt).
// prettier-ignore
const ArabicJoiningRanges = {
${joiningRanges}};

export { ArabicJoiningRanges, BidiClassRanges, BidiMirroringPairs };
`;

fs.writeFileSync(
  new URL("../../src/core/bidi_tables.js", import.meta.url),
  output
);
