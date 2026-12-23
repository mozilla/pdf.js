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

import { StampAnnotationElement } from "../../src/display/annotation_layer.js";

describe("annotation_layer", function () {
  // The dispatch methods live on AnnotationElement, which is not exported;
  // use an exported subclass prototype without running its constructor
  // (which would require a DOM).
  function makeElement() {
    const element = Object.create(StampAnnotationElement.prototype);
    element.data = { id: "test" };
    element.container = { style: {} };
    element.linkService = { eventBus: null };
    element.enableScripting = true;
    element.storedValues = [];
    element.annotationStorage = {
      setValue(id, value) {
        element.storedValues.push([id, value]);
      },
      getRawValue() {
        return null;
      },
    };
    return element;
  }

  describe("_dispatchEventFromSandbox", function () {
    it("ignores inherited-property names and applies the rest", function () {
      const element = makeElement();
      const detail = JSON.parse(
        '{"__proto__":1,"constructor":1,"toString":1,"hidden":true}'
      );
      expect(() => {
        element._dispatchEventFromSandbox(
          {},
          { detail, target: { style: {} } }
        );
      }).not.toThrow();
      expect(element.container.style.visibility).toEqual("hidden");
    });

    it("ignores malformed colors and applies the rest", function () {
      const element = makeElement();
      const target = { style: {} };
      expect(() => {
        element._dispatchEventFromSandbox(
          {},
          { detail: { bgColor: null, hidden: true }, target }
        );
        element._dispatchEventFromSandbox(
          {},
          { detail: { bgColor: ["unknown", 1] }, target }
        );
      }).not.toThrow();
      expect(element.container.style.visibility).toEqual("hidden");
      expect(target.style.backgroundColor).toBeUndefined();
    });

    it("applies a valid color", function () {
      const element = makeElement();
      const target = { style: {} };
      element._dispatchEventFromSandbox(
        {},
        { detail: { bgColor: ["RGB", 1, 0, 0] }, target }
      );
      expect(target.style.backgroundColor).toEqual("#ff0000");
      expect(element.storedValues).toEqual([
        ["test", { backgroundColor: [255, 0, 0] }],
      ]);
    });
  });
});
