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

import { Dict, Name } from "../../src/core/primitives.js";
import {
  GlobalColorSpaceCache,
  LocalColorSpaceCache,
} from "../../src/core/image_utils.js";
import { buildPostScriptJsFunction } from "../../src/core/postscript/js_evaluator.js";
import { compilePatternInfo } from "../../src/core/obj_bin_transform_core.js";
import { IDENTITY_MATRIX } from "../../src/core/core_utils.js";
import { Pattern } from "../../src/core/pattern.js";
import { PatternInfo } from "../../src/display/obj_bin_transform_display.js";
import { PDFFunctionFactory } from "../../src/core/function.js";
import { StringStream } from "../../src/core/stream.js";
import { XRefMock } from "./test_utils.js";

describe("pattern", function () {
  describe("FunctionBasedShading", function () {
    function createFunctionBasedShading({
      colorSpace = "DeviceRGB",
      domain = [0, 1, 0, 1],
      matrix = [2, 0, 0, 3, 10, 20],
      background = null,
      fn = (src, srcOffset, dest, destOffset) => {
        dest[destOffset] = src[srcOffset];
        dest[destOffset + 1] = src[srcOffset + 1];
        dest[destOffset + 2] = 0;
      },
      numInputs = 2,
      numOutputs = 3,
    } = {}) {
      const dict = new Dict();
      dict.set("ShadingType", 1);
      if (Array.isArray(colorSpace)) {
        // `setIfName` only accepts a name, and would silently drop an Array.
        dict.set("ColorSpace", colorSpace);
      } else {
        dict.setIfName("ColorSpace", colorSpace);
      }
      dict.set("Domain", domain);
      dict.set("Matrix", matrix);
      if (background) {
        dict.set("Background", background);
      }
      dict.set("Function", {
        fn: Object.assign(fn, { numInputs, numOutputs }),
      });

      const pdfFunctionFactory = {
        create: fnObj => fnObj.fn,
      };
      const xref = {
        fetchIfRef: obj => obj,
      };

      return Pattern.parseShading(
        dict,
        xref,
        /* res = */ null,
        pdfFunctionFactory,
        new GlobalColorSpaceCache(),
        new LocalColorSpaceCache()
      );
    }

    function getMeshIR(shading) {
      return shading.getIR(shading.getSamplingGrid(IDENTITY_MATRIX));
    }

    function createCalculator(...codes) {
      const dict = new Dict();
      dict.set("FunctionType", 4);
      dict.set("Domain", [0, 1, 0, 1]);
      dict.set("Range", [0, 1]);
      return new PDFFunctionFactory({ xref: new XRefMock() }).create(
        codes.map(code => new StringStream(code, dict)),
        /* parseArray = */ true
      );
    }

    it("must preserve sub-unit stripes between mesh vertices (issue 22814)", async function () {
      const shading = await createFunctionBasedShading({
        colorSpace: "DeviceGray",
        matrix: [534, 0, 0, 775, 0, 0],
        // One 0.75-unit stripe in each 23.25-unit period.
        fn: await createCalculator(
          "{ exch pop 775 mul 23.25 div dup floor sub 0.5 sub abs 1 62 div lt { 1 } { 0 } ifelse }"
        ),
        numOutputs: 1,
      });
      const grid = shading.getSamplingGrid(IDENTITY_MATRIX);
      expect(grid).toEqual([1, 775]);
      const [, , , colors] = shading.getIR(grid);
      // Each row of the strip starts with the color of its lower edge.
      let stripes = 0,
        inStripe = false;
      for (let i = 0; i < colors.length; i += 6 * 4) {
        const painted = colors[i] > 0;
        if (painted && !inStripe) {
          stripes++;
        }
        inStripe = painted;
      }
      expect(stripes).toEqual(33);
    });

    it("must also sample the strip vertices with the JS evaluator", async function () {
      const shading = await createFunctionBasedShading({
        colorSpace: "DeviceGray",
        matrix: [1024, 0, 0, 1024, 0, 0],
        fn: buildPostScriptJsFunction(
          "{ pop 0.5 sub abs 0.00005 lt { 1 } { 0 } ifelse }",
          [0, 1, 0, 1],
          [0, 1]
        ),
        numOutputs: 1,
      });
      const grid = shading.getSamplingGrid(IDENTITY_MATRIX);
      expect(grid).toEqual([1024, 1]);
      const [, , , colors] = shading.getIR(grid);
      expect(colors[512 * 6 * 4]).toBeGreaterThan(0);
    });

    it("must use the transformed length of the varying axis", async function () {
      const shading = await createFunctionBasedShading({
        matrix: [0, 300, -200, 0, 0, 0],
        fn: await createCalculator(
          "{ pop }",
          "{ pop dup mul }",
          "{ pop pop 0 }"
        ),
      });
      expect(shading.getSamplingGrid(IDENTITY_MATRIX)).toEqual([300, 200]);
      expect(shading.getSamplingGrid([2, 0, 0, 3, 0, 0])).toEqual([900, 1]);
      // At the strip limit RGB conversion spans multiple batches.
      const grid = shading.getSamplingGrid([1, 0, 0, 100, 0, 0]);
      expect(grid).toEqual([4096, 1]);
      const [, , , colors] = shading.getIR(grid);
      expect(Array.from(colors.subarray(0, 3))).toEqual([0, 0, 0]);
      expect(Array.from(colors.subarray(-8, -5))).toEqual([255, 255, 0]);
    });

    it("must keep both axes if one only occurs in a condition", async function () {
      const shading = await createFunctionBasedShading({
        colorSpace: "DeviceGray",
        matrix: [900, 0, 0, 700, 0, 0],
        fn: await createCalculator("{ 0.5 lt { 1 exch sub } if }"),
        numOutputs: 1,
      });
      expect(shading.getSamplingGrid(IDENTITY_MATRIX)).toEqual([512, 512]);
    });

    it("must convert Type 1 shading into packed mesh IR", async function () {
      const shading = await createFunctionBasedShading();
      const ir = getMeshIR(shading);

      expect(ir[0]).toEqual("Mesh");
      expect(ir[1]).toEqual(1);
      // Vertices are pre-expanded: 3×4 lattice →
      // 6 quads → 12 triangles → 36 vertices
      expect(ir[2]).toBeInstanceOf(Float32Array);
      expect(ir[2].length).toEqual(72); // 36 vertices × 2 coords
      expect(ir[3]).toBeInstanceOf(Uint8Array);
      expect(ir[3].length).toEqual(144); // 36 vertices × 4 bytes
      expect(ir[4]).toEqual(36); // vertexCount
      expect(ir[5]).toEqual([10, 20, 12, 23]);
      expect(ir[6]).toBeNull();
      expect(ir[7]).toBeNull();
    });

    it("must bound the color component buffer while batching", async function () {
      const numComps = 32;
      let batchStarts = 0;
      let componentBufferLength = 0;
      const colorSpace = [
        Name.get("DeviceN"),
        Array.from({ length: numComps }, (_, i) => Name.get(`Colorant${i}`)),
        Name.get("DeviceRGB"),
        {
          fn(src, srcOffset, dest, destOffset) {
            dest[destOffset] = src[srcOffset];
            dest[destOffset + 1] = src[srcOffset + 1];
            dest[destOffset + 2] = src[srcOffset + 2];
          },
        },
      ];
      const shading = await createFunctionBasedShading({
        colorSpace,
        matrix: [64, 0, 0, 64, 0, 0],
        fn(src, srcOffset, dest, destOffset) {
          if (destOffset === 0) {
            batchStarts++;
            componentBufferLength = dest.length;
          }
          dest[destOffset] = src[srcOffset];
          dest[destOffset + 1] = src[srcOffset + 1];
          dest[destOffset + 2] = 0.5;
          dest.fill(0, destOffset + 3, destOffset + numComps);
        },
        numOutputs: numComps,
      });
      const [, , , colors] = getMeshIR(shading);

      const totalVertices = (64 + 1) ** 2;
      expect(batchStarts).toBeGreaterThan(1);
      expect(componentBufferLength).toBeLessThan(totalVertices * numComps);
      expect(Array.from(colors.subarray(0, 4))).toEqual([0, 0, 128, 0]);
    });

    it("must keep mesh colors intact through binary serialization", async function () {
      const shading = await createFunctionBasedShading({
        background: [0.25, 0.5, 0.75],
      });
      const ir = getMeshIR(shading);
      const buffer = compilePatternInfo(ir);
      const reconstructedIR = new PatternInfo(buffer).getIR();

      expect(reconstructedIR[0]).toEqual("Mesh");
      expect(reconstructedIR[1]).toEqual(1);
      expect(Array.from(reconstructedIR[2])).toEqual(Array.from(ir[2]));
      expect(Array.from(reconstructedIR[3])).toEqual(Array.from(ir[3]));
      expect(Array.from(reconstructedIR[7])).toEqual([64, 128, 191]);
    });

    it("must sample the upper and right edges half a step inside", async function () {
      const shading = await createFunctionBasedShading({
        colorSpace: "DeviceGray",
        fn(src, srcOffset, dest, destOffset) {
          dest[destOffset] =
            src[srcOffset] === 1 || src[srcOffset + 1] === 1 ? 1 : 0;
        },
        numOutputs: 1,
      });
      const [, , , colors] = getMeshIR(shading);

      expect(colors.length).toEqual(144);
      expect(Array.from(colors)).toEqual(new Array(144).fill(0));
    });

    it("must ignore a function with the wrong dimensions", async function () {
      expect(
        (await createFunctionBasedShading({ numInputs: 1 })).getIR()
      ).toEqual(["Dummy"]);
      expect(
        (await createFunctionBasedShading({ numOutputs: 1 })).getIR()
      ).toEqual(["Dummy"]);
    });
  });

  describe("RadialAxialShading", function () {
    function createAxialShading({ numInputs, numOutputs }) {
      const dict = new Dict();
      dict.set("ShadingType", 2);
      dict.setIfName("ColorSpace", "DeviceRGB");
      dict.set("Coords", [0, 0, 100, 0]);
      dict.set("Extend", [true, true]);
      dict.set("Function", {
        fn: Object.assign(
          (src, srcOffset, dest, destOffset) => {
            dest.fill(src[srcOffset], destOffset, destOffset + numOutputs);
          },
          { numInputs, numOutputs }
        ),
      });

      return Pattern.parseShading(
        dict,
        /* xref = */ { fetchIfRef: obj => obj },
        /* res = */ null,
        /* pdfFunctionFactory = */ { create: fnObj => fnObj.fn },
        new GlobalColorSpaceCache(),
        new LocalColorSpaceCache()
      );
    }

    it("must accept a 1-in, n-out function", async function () {
      const ir = (
        await createAxialShading({ numInputs: 1, numOutputs: 3 })
      ).getIR();

      expect(ir[0]).toEqual("RadialAxial");
      expect(ir[3]).toEqual([
        [0, "#000000"],
        [1, "#ffffff"],
      ]);
    });

    it("must ignore a function with the wrong dimensions", async function () {
      expect(
        (await createAxialShading({ numInputs: 18, numOutputs: 3 })).getIR()
      ).toEqual(["Dummy"]);
      expect(
        (await createAxialShading({ numInputs: 1, numOutputs: 1 })).getIR()
      ).toEqual(["Dummy"]);
    });
  });
});
