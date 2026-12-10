/* Copyright 2015 Mozilla Foundation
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
  BaseException,
  createPromiseCapability,
  DrawOPS,
  Util,
  warn,
} from "../shared/util.js";
import { MathClamp } from "../shared/math_clamp.js";

class PixelsPerInch {
  static CSS = 96.0;

  static PDF = 72.0;

  static PDF_TO_CSS_UNITS = this.CSS / this.PDF;
}

class RenderingCancelledException extends BaseException {
  constructor(msg, extraDelay = 0) {
    super(msg, "RenderingCancelledException");
    this.extraDelay = extraDelay;
  }
}

function getRGBA(color) {
  if (color.startsWith("#")) {
    // #RRGGBB or #RRGGBBAA
    const hex = color.slice(1);
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
      hex.length >= 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1,
    ];
  }

  if (color.startsWith("rgb(")) {
    // getComputedStyle(...).color returns a `rgb(R, G, B)` color.
    const [r, g, b] = color
      .slice(/* "rgb(".length */ 4, -1) // Strip out "rgb(" and ")".
      .split(",")
      .map(x => parseInt(x, 10));
    return [r, g, b, 1];
  }

  if (color.startsWith("rgba(")) {
    const parts = color
      .slice(/* "rgba(".length */ 5, -1) // Strip out "rgba(" and ")".
      .split(",");
    return [
      parseInt(parts[0], 10),
      parseInt(parts[1], 10),
      parseInt(parts[2], 10),
      parseFloat(parts[3]),
    ];
  }

  // color(srgb r g b / a) — CSS Color 4, used e.g. by Firefox alpha inputs.
  // Components are in [0, 1]; alpha may be "none" (treated as fully opaque).
  const m = color.match(
    /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+|none))?\)$/
  );
  if (m) {
    return [
      Math.round(parseFloat(m[1]) * 255),
      Math.round(parseFloat(m[2]) * 255),
      Math.round(parseFloat(m[3]) * 255),
      m[4] !== undefined && m[4] !== "none" ? parseFloat(m[4]) : 1,
    ];
  }

  return null;
}

function getRGB(color) {
  const rgba = getRGBA(color);
  if (!rgba) {
    warn(`Not a valid color format: "${color}"`);
    return [0, 0, 0];
  }
  return rgba.slice(0, 3);
}

function getCurrentTransform(ctx) {
  const { a, b, c, d, e, f } = ctx.getTransform();
  return [a, b, c, d, e, f];
}

function getCurrentTransformInverse(ctx) {
  const { a, b, c, d, e, f } = ctx.getTransform().invertSelf();
  return [a, b, c, d, e, f];
}

function applyOpacity(color, opacity) {
  opacity = MathClamp(opacity ?? 1, 0, 1);
  const white = 255 * (1 - opacity);
  return color.map(c => Math.round(c * opacity + white));
}

function RGBToHSL(rgb, output) {
  const r = rgb[0] / 255;
  const g = rgb[1] / 255;
  const b = rgb[2] / 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;

  if (max === min) {
    // achromatic
    output[0] = output[1] = 0; // hue and saturation are 0
  } else {
    const d = max - min;
    output[1] = l < 0.5 ? d / (max + min) : d / (2 - max - min);
    // hue
    switch (max) {
      case r:
        output[0] = ((g - b) / d + (g < b ? 6 : 0)) * 60;
        break;
      case g:
        output[0] = ((b - r) / d + 2) * 60;
        break;
      case b:
        output[0] = ((r - g) / d + 4) * 60;
        break;
    }
  }
  output[2] = l;
}

function HSLToRGB(hsl, output) {
  const h = hsl[0];
  const s = hsl[1];
  const l = hsl[2];
  const c = (1 - Math.abs(2 * l - 1)) * s * 255; // chroma
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l * 255 - c / 2;

  switch (Math.floor(h / 60)) {
    case 0:
      output[0] = c + m;
      output[1] = x + m;
      output[2] = m;
      break;
    case 1:
      output[0] = x + m;
      output[1] = c + m;
      output[2] = m;
      break;
    case 2:
      output[0] = m;
      output[1] = c + m;
      output[2] = x + m;
      break;
    case 3:
      output[0] = m;
      output[1] = x + m;
      output[2] = c + m;
      break;
    case 4:
      output[0] = x + m;
      output[1] = m;
      output[2] = c + m;
      break;
    case 5:
    case 6:
      output[0] = c + m;
      output[1] = m;
      output[2] = x + m;
      break;
  }
}

function computeLuminance(x) {
  return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance([r, g, b]) {
  return (
    0.2126 * computeLuminance(r / 255) +
    0.7152 * computeLuminance(g / 255) +
    0.0722 * computeLuminance(b / 255)
  );
}

// Cache for the findContrastColor function, to improve performance.
const contrastCache = new Map();

/**
 * Adjust the HSL lightness of the base color to reach a contrast ratio
 * of 12:1, 7:1, or 4.5:1 against the fixed color, in order of preference.
 * @param {Array<number>} baseColor - The base RGB color, with byte channels.
 * @param {Array<number>} fixedColor - The fixed RGB color, with byte channels.
 * @returns {string}
 */
function findContrastColor(baseColor, fixedColor) {
  const key =
    baseColor[0] +
    baseColor[1] * 0x100 +
    baseColor[2] * 0x10000 +
    fixedColor[0] * 0x1000000 +
    fixedColor[1] * 0x100000000 +
    fixedColor[2] * 0x10000000000;
  const cachedValue = contrastCache.get(key);
  if (cachedValue) {
    return cachedValue;
  }
  const fixedTerm = relativeLuminance(fixedColor) + 0.05;
  const blackContrast = fixedTerm / 0.05;
  const whiteContrast = 1.05 / fixedTerm;
  const lighten = whiteContrast > blackContrast;
  const maxContrast = Math.max(blackContrast, whiteContrast);

  // Allow for dimmed comment text when possible. For mid-tone foregrounds,
  // fall back to the WCAG enhanced (7:1) or minimum (4.5:1) ratio.
  const minContrast = [12, 7].find(c => c <= maxContrast) ?? 4.5;

  const hsl = [];
  RGBToHSL(baseColor, hsl);
  // Bias the starting color in the direction of greater contrast.
  let lightness = lighten ? Math.sqrt(hsl[2]) : 1 - Math.sqrt(1 - hsl[2]);

  // Measure the rounded RGB bytes that will be written to the hex color.
  const rgb = new Uint8ClampedArray(3);
  const contrastAt = value => {
    hsl[2] = value;
    HSLToRGB(hsl, rgb);
    const candidateTerm = relativeLuminance(rgb) + 0.05;
    return lighten ? candidateTerm / fixedTerm : fixedTerm / candidateTerm;
  };
  if (contrastAt(lightness) < minContrast) {
    let passing = lighten ? 1 : 0;
    let failing = lightness;
    while (Math.abs(passing - failing) > 0.005) {
      lightness = (passing + failing) / 2;
      if (contrastAt(lightness) >= minContrast) {
        passing = lightness;
      } else {
        failing = lightness;
      }
    }
    hsl[2] = passing;
    HSLToRGB(hsl, rgb);
  }

  const color = Util.makeHexColor(...rgb);
  contrastCache.set(key, color);
  return color;
}

function makePathFromDrawOPS(data) {
  // Using a SVG string is slightly slower than using the following loop.
  const path = new Path2D();
  if (!data) {
    return path;
  }
  for (let i = 0, ii = data.length; i < ii;) {
    switch (data[i++]) {
      case DrawOPS.moveTo:
        path.moveTo(data[i++], data[i++]);
        break;
      case DrawOPS.lineTo:
        path.lineTo(data[i++], data[i++]);
        break;
      case DrawOPS.curveTo:
        path.bezierCurveTo(
          data[i++],
          data[i++],
          data[i++],
          data[i++],
          data[i++],
          data[i++]
        );
        break;
      case DrawOPS.quadraticCurveTo:
        path.quadraticCurveTo(data[i++], data[i++], data[i++], data[i++]);
        break;
      case DrawOPS.closePath:
        path.closePath();
        break;
      default:
        warn(`Unrecognized drawing path operator: ${data[i - 1]}`);
        break;
    }
  }
  return path;
}

let yieldChannel = null;
const yieldResolvers = [];

// Use messages to avoid the 4 ms minimum delay on nested timers.
function yieldToEventLoop() {
  if (!yieldChannel) {
    yieldChannel = new MessageChannel();
    yieldChannel.port1.onmessage = () => {
      yieldResolvers.shift()();
    };
  }
  const { promise, resolve } = createPromiseCapability();
  yieldResolvers.push(resolve);
  yieldChannel.port2.postMessage(null);
  return promise;
}

export {
  applyOpacity,
  computeLuminance,
  findContrastColor,
  getCurrentTransform,
  getCurrentTransformInverse,
  getRGB,
  getRGBA,
  makePathFromDrawOPS,
  PixelsPerInch,
  relativeLuminance,
  RenderingCancelledException,
  yieldToEventLoop,
};
