/* Copyright 2021 Mozilla Foundation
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
  AnnotationPrefix,
  makeArr,
  shadow,
  stringToUTF8String,
  warn,
} from "../shared/util.js";
import {
  Dict,
  isDict,
  isName,
  Name,
  Ref,
  RefMap,
  RefSet,
} from "./primitives.js";
import { lookupNormalRect, MissingDataException } from "./core_utils.js";
import { stringToAsciiOrUTF16BE, stringToPDFString } from "./string_utils.js";
import { BaseStream } from "./base_stream.js";
import { FileSpec } from "./file_spec.js";
import { NumberTree } from "./name_number_tree.js";

const MAX_DEPTH = 40;
const TABLE_SPAN_ATTRIBUTES = [
  ["RowSpan", "rowSpan"],
  ["ColSpan", "colSpan"],
];

const StructElementType = {
  PAGE_CONTENT: 1,
  STREAM_CONTENT: 2,
  OBJECT: 3,
  ANNOTATION: 4,
  ELEMENT: 5,
};

class StructTreeRoot {
  kidRefToPosition = undefined;

  parentTree = null;

  roleMap = new Map();

  structParentIds = null;

  #actualTexts = null;

  #computeActualTexts = null;

  #elementActualTexts = null;

  #elementsByPage = null;

  constructor(xref, rootDict, rootRef) {
    this.xref = xref;
    this.dict = rootDict;
    this.ref = rootRef instanceof Ref ? rootRef : null;

    const roleMap = rootDict.get("RoleMap");
    if (roleMap instanceof Dict) {
      for (const [key, value] of roleMap) {
        if (value instanceof Name) {
          this.roleMap.set(key, value.name);
        }
      }
    }
    const parentTree = rootDict.getRaw("ParentTree");
    if (parentTree) {
      this.parentTree = new NumberTree(parentTree, xref);
    }
  }

  getKidPosition(kidRef) {
    if (this.kidRefToPosition === undefined) {
      const obj = this.dict.get("K");
      if (Array.isArray(obj)) {
        const map = (this.kidRefToPosition = new Map());
        for (let i = 0, ii = obj.length; i < ii; i++) {
          const ref = obj[i];
          if (ref) {
            map.set(ref.toString(), i);
          }
        }
      } else if (obj instanceof Dict) {
        this.kidRefToPosition = new Map([[obj.objId, 0]]);
      } else if (!obj) {
        this.kidRefToPosition = new Map();
      } else {
        this.kidRefToPosition = null;
      }
    }
    return this.kidRefToPosition
      ? (this.kidRefToPosition.get(kidRef) ?? NaN)
      : -1;
  }

  /**
   * Map the MCIDs of a content stream to the /ActualText of the outermost
   * structure element containing them.
   * @param {number} structParents - The stream's /StructParents entry.
   * @returns {Map<number, {text: string}> | null}
   */
  getActualTexts(structParents) {
    return (this.#actualTexts ??= new Map()).getOrInsertComputed(
      structParents,
      (this.#computeActualTexts ??= this.#buildActualTexts.bind(this))
    );
  }

  #buildActualTexts(structParents) {
    const parents = this.parentTree.get(structParents);
    let actualTexts = null;
    if (Array.isArray(parents)) {
      for (const [mcid, parent] of parents.entries()) {
        const entry = this.#getElementActualText(parent);
        if (entry) {
          (actualTexts ??= new Map()).set(mcid, entry);
        }
      }
    }
    return actualTexts;
  }

  /**
   * Get the /ActualText of the outermost structure element containing a
   * content item, e.g. a form XObject referenced by an OBJR.
   * @param {number} structParent - The item's /StructParent entry.
   * @returns {{text: string} | null}
   */
  getActualText(structParent) {
    return this.#getElementActualText(this.parentTree.get(structParent));
  }

  #getElementActualText(parent) {
    const cache = (this.#elementActualTexts ??= new WeakMap());
    const ancestors = new Set();
    let entry = null;
    for (
      let dict = this.xref.fetchIfRef(parent);
      dict instanceof Dict && dict !== this.dict;
      dict = dict.get("P")
    ) {
      const cached = cache.get(dict);
      if (cached !== undefined) {
        entry = cached;
        break;
      }
      if (ancestors.has(dict)) {
        // A cyclic chain has no outermost element.
        entry = false;
        break;
      }
      ancestors.add(dict);
    }
    // Descendants share their outermost replacement's identity.
    for (const dict of [...ancestors].reverse()) {
      if (entry === null) {
        const text = dict.get("ActualText");
        if (typeof text === "string") {
          entry = { text };
        }
      }
      cache.set(dict, entry);
    }
    return entry || null;
  }

  getElementsForPage(pageRef) {
    if (!this.#elementsByPage) {
      const elementsByPage = new RefMap();
      const visited = new Set();
      const walk = (dict, level) => {
        if (!(dict instanceof Dict) || visited.has(dict)) {
          return;
        }
        if (level > MAX_DEPTH) {
          warn("StructTree MAX_DEPTH reached.");
          return;
        }
        visited.add(dict);

        const elementPageRef = dict.getRaw("Pg");
        const kids = dict.get("K");
        for (let kid of Array.isArray(kids) ? kids : [kids]) {
          kid = this.xref.fetchIfRef(kid);
          let contentPageRef = elementPageRef;
          if (kid instanceof Dict) {
            const type = kid.get("Type");
            if (!isName(type, "MCR") && !isName(type, "OBJR")) {
              walk(kid, level + 1);
              continue;
            }
            const kidPageRef = kid.getRaw("Pg");
            if (kidPageRef instanceof Ref) {
              contentPageRef = kidPageRef;
            }
          } else if (!Number.isInteger(kid)) {
            continue;
          }
          if (!(contentPageRef instanceof Ref)) {
            continue;
          }
          const elements = elementsByPage.getOrPutComputed(
            contentPageRef,
            makeArr
          );
          if (elements.at(-1) !== dict) {
            elements.push(dict);
          }
        }
      };

      const kids = this.dict.get("K");
      for (const kid of Array.isArray(kids) ? kids : [kids]) {
        walk(this.xref.fetchIfRef(kid), 0);
      }
      this.#elementsByPage = elementsByPage;
    }
    return this.#elementsByPage.get(pageRef);
  }

  #addIdToPage(pageRef, id, type, objId) {
    if (!(pageRef instanceof Ref) || id < 0) {
      return;
    }
    (this.structParentIds ??= new RefMap())
      .getOrPutComputed(pageRef, makeArr)
      .push([id, type, objId]);
  }

  addAnnotationIdToPage(pageRef, id, ref) {
    this.#addIdToPage(
      pageRef,
      id,
      StructElementType.ANNOTATION,
      ref instanceof Ref ? ref.toString() : null
    );
  }

  static async canCreateStructureTree({
    catalogRef,
    pdfManager,
    newAnnotationsByPage,
  }) {
    if (!(catalogRef instanceof Ref)) {
      warn("Cannot save the struct tree: no catalog reference.");
      return false;
    }

    let nextKey = 0;
    let hasNothingToUpdate = true;

    for (const [pageIndex, elements] of newAnnotationsByPage) {
      const { ref: pageRef } = await pdfManager.getPage(pageIndex);
      if (!(pageRef instanceof Ref)) {
        warn(`Cannot save the struct tree: page ${pageIndex} has no ref.`);
        hasNothingToUpdate = true;
        break;
      }
      for (const element of elements) {
        if (element.accessibilityData?.type) {
          // Each tag must have a structure type.
          element.parentTreeId = nextKey++;
          hasNothingToUpdate = false;
        }
      }
    }

    if (hasNothingToUpdate) {
      for (const elements of newAnnotationsByPage.values()) {
        for (const element of elements) {
          delete element.parentTreeId;
        }
      }
      return false;
    }

    return true;
  }

  static async createStructureTree({
    newAnnotationsByPage,
    xref,
    catalogRef,
    pdfManager,
    changes,
  }) {
    const root = await pdfManager.ensureCatalog("cloneDict");
    const cache = new RefMap();
    cache.put(catalogRef, root);

    const structTreeRootRef = xref.getNewTemporaryRef();
    root.set("StructTreeRoot", structTreeRootRef);

    const structTreeRoot = new Dict(xref);
    structTreeRoot.set("Type", Name.get("StructTreeRoot"));
    const parentTreeRef = xref.getNewTemporaryRef();
    structTreeRoot.set("ParentTree", parentTreeRef);
    const kids = [];
    structTreeRoot.set("K", kids);
    cache.put(structTreeRootRef, structTreeRoot);

    const parentTree = new Dict(xref);
    const nums = [];
    parentTree.set("Nums", nums);

    const nextKey = await this.#writeKids({
      newAnnotationsByPage,
      structTreeRootRef,
      structTreeRoot: null,
      kids,
      nums,
      xref,
      pdfManager,
      changes,
      cache,
    });
    structTreeRoot.set("ParentTreeNextKey", nextKey);

    cache.put(parentTreeRef, parentTree);

    for (const [ref, obj] of cache.items()) {
      changes.put(ref, {
        data: obj,
      });
    }
  }

  async canUpdateStructTree({ pdfManager, newAnnotationsByPage }) {
    if (!this.ref) {
      warn("Cannot update the struct tree: no root reference.");
      return false;
    }

    let nextKey = this.dict.get("ParentTreeNextKey");
    if (!Number.isInteger(nextKey) || nextKey < 0) {
      warn("Cannot update the struct tree: invalid next key.");
      return false;
    }

    const parentTree = this.dict.get("ParentTree");
    if (!(parentTree instanceof Dict)) {
      warn("Cannot update the struct tree: ParentTree isn't a dict.");
      return false;
    }
    const nums = parentTree.get("Nums");
    if (!Array.isArray(nums)) {
      warn("Cannot update the struct tree: nums isn't an array.");
      return false;
    }
    const numberTree = new NumberTree(parentTree, this.xref);

    for (const pageIndex of newAnnotationsByPage.keys()) {
      const { pageDict } = await pdfManager.getPage(pageIndex);
      if (!pageDict.has("StructParents")) {
        // StructParents is required when the content stream has some tagged
        // contents but a page can just have tagged annotations.
        continue;
      }
      const id = pageDict.get("StructParents");
      if (!Number.isInteger(id) || !Array.isArray(numberTree.get(id))) {
        warn(`Cannot save the struct tree: page ${pageIndex} has a wrong id.`);
        return false;
      }
    }

    let hasNothingToUpdate = true;
    for (const [pageIndex, elements] of newAnnotationsByPage) {
      const { pageDict } = await pdfManager.getPage(pageIndex);
      StructTreeRoot.#collectParents({
        elements,
        xref: this.xref,
        pageDict,
        numberTree,
      });

      for (const element of elements) {
        if (element.accessibilityData?.type) {
          // structParent can be undefined and in this case the positivity check
          // will fail (it's why the expression isn't equivalent to a `.<.`).
          if (!(element.accessibilityData.structParent >= 0)) {
            // Each tag must have a structure type.
            element.parentTreeId = nextKey++;
          }
          hasNothingToUpdate = false;
        }
      }
    }

    if (hasNothingToUpdate) {
      for (const elements of newAnnotationsByPage.values()) {
        for (const element of elements) {
          delete element.parentTreeId;
          delete element.structTreeParent;
        }
      }
      return false;
    }

    return true;
  }

  async updateStructureTree({ newAnnotationsByPage, pdfManager, changes }) {
    const { ref: structTreeRootRef, xref } = this;
    const structTreeRoot = this.dict.clone();
    const cache = new RefMap();
    cache.put(structTreeRootRef, structTreeRoot);

    let parentTreeRef = structTreeRoot.getRaw("ParentTree");
    let parentTree;
    if (parentTreeRef instanceof Ref) {
      parentTree = xref.fetch(parentTreeRef);
    } else {
      parentTree = parentTreeRef;
      parentTreeRef = xref.getNewTemporaryRef();
      structTreeRoot.set("ParentTree", parentTreeRef);
    }
    parentTree = parentTree.clone();
    cache.put(parentTreeRef, parentTree);

    let nums = parentTree.getRaw("Nums");
    let numsRef = null;
    if (nums instanceof Ref) {
      numsRef = nums;
      nums = xref.fetch(numsRef);
    }
    nums = nums.slice();
    if (!numsRef) {
      parentTree.set("Nums", nums);
    }

    const newNextKey = await StructTreeRoot.#writeKids({
      newAnnotationsByPage,
      structTreeRootRef,
      structTreeRoot: this,
      kids: null,
      nums,
      xref,
      pdfManager,
      changes,
      cache,
    });

    if (newNextKey === -1) {
      // No new tags were added.
      return;
    }

    structTreeRoot.set("ParentTreeNextKey", newNextKey);

    if (numsRef) {
      cache.put(numsRef, nums);
    }

    for (const [ref, obj] of cache.items()) {
      changes.put(ref, {
        data: obj,
      });
    }
  }

  static async #writeKids({
    newAnnotationsByPage,
    structTreeRootRef,
    structTreeRoot,
    kids,
    nums,
    xref,
    pdfManager,
    changes,
    cache,
  }) {
    const objr = Name.get("OBJR");
    let nextKey = -1;
    let structTreePageObjs;

    for (const [pageIndex, elements] of newAnnotationsByPage) {
      const page = await pdfManager.getPage(pageIndex);
      const { ref: pageRef } = page;
      const isPageRef = pageRef instanceof Ref;
      for (const {
        accessibilityData,
        ref,
        parentTreeId,
        structTreeParent,
      } of elements) {
        if (!accessibilityData?.type) {
          continue;
        }

        // We've some accessibility data, so we need to create a new tag or
        // update an existing one.
        const { structParent } = accessibilityData;

        if (
          structTreeRoot &&
          Number.isInteger(structParent) &&
          structParent >= 0
        ) {
          let objs = (structTreePageObjs ||= new Map()).get(pageIndex);
          if (objs === undefined) {
            // We need to collect the objects for the page.
            const structTreePage = new StructTreePage(
              structTreeRoot,
              page.pageDict
            );
            objs = structTreePage.collectObjects(pageRef);
            structTreePageObjs.set(pageIndex, objs);
          }
          const objRef = objs?.get(structParent);
          if (objRef) {
            // We update the existing tag.
            const tagDict = xref.fetch(objRef).clone();
            StructTreeRoot.#writeProperties(tagDict, accessibilityData);
            if (!accessibilityData.alt) {
              tagDict.delete("Alt");
              if (!accessibilityData.actualText) {
                // PDF.js uses ActualText when Alt is missing.
                tagDict.delete("ActualText");
              }
            }
            changes.put(objRef, {
              data: tagDict,
            });
            continue;
          }
        }
        nextKey = Math.max(nextKey, parentTreeId);

        const tagRef = xref.getNewTemporaryRef();
        const tagDict = new Dict(xref);

        StructTreeRoot.#writeProperties(tagDict, accessibilityData);

        await this.#updateParentTag({
          structTreeParent,
          tagDict,
          newTagRef: tagRef,
          structTreeRootRef,
          fallbackKids: kids,
          xref,
          cache,
        });

        const objDict = new Dict(xref);
        tagDict.set("K", objDict);
        objDict.set("Type", objr);
        if (isPageRef) {
          // Pg is optional.
          objDict.set("Pg", pageRef);
        }
        objDict.set("Obj", ref);

        cache.put(tagRef, tagDict);
        nums.push(parentTreeId, tagRef);
      }
    }
    return nextKey + 1;
  }

  static #writeProperties(
    tagDict,
    { type, title, lang, alt, expanded, actualText }
  ) {
    // The structure type is required.
    tagDict.set("S", Name.get(type));

    if (title) {
      tagDict.set("T", stringToAsciiOrUTF16BE(title));
    }
    if (lang) {
      tagDict.set("Lang", stringToAsciiOrUTF16BE(lang));
    }
    if (alt) {
      tagDict.set("Alt", stringToAsciiOrUTF16BE(alt));
    }
    if (expanded) {
      tagDict.set("E", stringToAsciiOrUTF16BE(expanded));
    }
    if (actualText) {
      tagDict.set("ActualText", stringToAsciiOrUTF16BE(actualText));
    }
  }

  static #collectParents({ elements, xref, pageDict, numberTree }) {
    const parentArrays = new Map();
    for (const element of elements) {
      const parentId = element.structTreeParentId;
      if (!parentId) {
        continue;
      }
      const [contentId, mcidStr] = parentId.split("_mc", 2);
      const mcid = parseInt(mcidStr, 10);
      if (!Number.isInteger(mcid)) {
        continue;
      }
      const streamId = contentId.split("_x", 2)[1] || "";
      if (!parentArrays.has(streamId)) {
        let dict = pageDict;
        if (streamId) {
          const ref = Ref.fromString(streamId);
          const stream = ref ? xref.fetch(ref) : null;
          if (
            !(stream instanceof BaseStream) ||
            !isName(stream.dict.get("Subtype"), "Form")
          ) {
            parentArrays.set(streamId, null);
            continue;
          }
          dict = stream.dict;
        }
        const id = dict.get("StructParents");
        parentArrays.set(
          streamId,
          Number.isInteger(id) ? numberTree.get(id) : null
        );
      }

      const parentArray = parentArrays.get(streamId);
      if (!Array.isArray(parentArray)) {
        continue;
      }
      // MCIDs should index the parent array of their content stream, but
      // some files don't follow that.
      const refs = [parentArray[mcid], ...parentArray];
      for (const ref of refs) {
        if (!(ref instanceof Ref)) {
          continue;
        }
        const dict = xref.fetch(ref);
        if (
          !(dict instanceof Dict) ||
          !StructTreeRoot.#hasMcid(dict, mcid, streamId, xref)
        ) {
          continue;
        }
        const parentRef = dict.getRaw("P");
        if (parentRef instanceof Ref && xref.fetch(parentRef) instanceof Dict) {
          element.structTreeParent = { ref, dict };
        }
        break;
      }
    }
  }

  static #hasMcid(dict, mcid, streamId, xref) {
    const k = dict.get("K");
    for (let kid of Array.isArray(k) ? k : [k]) {
      kid = xref.fetchIfRef(kid);
      if (kid === mcid && !streamId) {
        return true;
      }
      if (
        kid instanceof Dict &&
        isName(kid.get("Type"), "MCR") &&
        kid.get("MCID") === mcid &&
        (!streamId || kid.getRaw("Stm")?.toString() === streamId)
      ) {
        return true;
      }
    }
    return false;
  }

  static async #updateParentTag({
    structTreeParent,
    tagDict,
    newTagRef,
    structTreeRootRef,
    fallbackKids,
    xref,
    cache,
  }) {
    let ref = null;
    let parentRef;
    if (structTreeParent) {
      ({ ref } = structTreeParent);

      // We get the parent of the tag.
      parentRef = structTreeParent.dict.getRaw("P") || structTreeRootRef;
    } else {
      parentRef = structTreeRootRef;
    }

    tagDict.set("P", parentRef);

    // We get the kids in order to insert a new tag at the right position.
    const parentDict = xref.fetchIfRef(parentRef);
    if (!parentDict) {
      fallbackKids.push(newTagRef);
      return;
    }

    const cachedParentDict = cache.getOrPutComputed(parentRef, () =>
      parentDict.clone()
    );
    const parentKidsRaw = cachedParentDict.getRaw("K");
    let cachedParentKids =
      parentKidsRaw instanceof Ref ? cache.get(parentKidsRaw) : null;
    if (!cachedParentKids) {
      cachedParentKids = xref.fetchIfRef(parentKidsRaw);
      cachedParentKids = Array.isArray(cachedParentKids)
        ? cachedParentKids.slice()
        : [parentKidsRaw];
      const parentKidsRef = xref.getNewTemporaryRef();
      cachedParentDict.set("K", parentKidsRef);
      cache.put(parentKidsRef, cachedParentKids);
    }

    const index = cachedParentKids.indexOf(ref);
    cachedParentKids.splice(
      index >= 0 ? index + 1 : cachedParentKids.length,
      0,
      newTagRef
    );
  }
}

/**
 * Instead of loading the whole tree we load just the page's relevant structure
 * elements, which means we need a wrapper structure to represent the tree.
 */
class StructElementNode {
  constructor(tree, dict) {
    this.tree = tree;
    this.xref = tree.xref;
    this.dict = dict;
    this.kids = [];
    this.parseKids();
  }

  get role() {
    const nameObj = this.dict.get("S");
    const name = nameObj instanceof Name ? nameObj.name : "";
    const { root } = this.tree;
    return root.roleMap.get(name) ?? name;
  }

  get mathML() {
    let AFs = this.dict.get("AF") || [];
    if (!Array.isArray(AFs)) {
      AFs = [AFs];
    }
    for (let af of AFs) {
      af = this.xref.fetchIfRef(af);
      if (
        !isDict(af, "Filespec") ||
        !isName(af.get("AFRelationship"), "Supplement")
      ) {
        continue;
      }
      const fileStream = FileSpec.pickPlatformItem(af.get("EF"));
      if (
        !(fileStream instanceof BaseStream) ||
        !isDict(fileStream.dict, "EmbeddedFile") ||
        !isName(fileStream.dict.get("Subtype"), "application/mathml+xml")
      ) {
        continue;
      }
      // The default encoding for xml files is UTF-8.
      return stringToUTF8String(fileStream.getString());
    }
    for (const attributes of this.attributes) {
      // This stuff isn't in the spec, but MS Office seems to use it.
      if (isName(attributes.get("O"), "MSFT_Office")) {
        const mathml = attributes.get("MSFT_MathML");
        return mathml ? stringToPDFString(mathml) : null;
      }
    }
    return null;
  }

  #collectAttributes(value, attributes) {
    const pending = [value];
    const visited = new RefSet();

    while (pending.length > 0) {
      value = pending.pop();
      if (value instanceof Ref) {
        // Only indirect references can make a PDF attribute graph cyclic.
        if (visited.has(value)) {
          continue;
        }
        visited.put(value);
        value = this.xref.fetch(value);
      }
      if (value instanceof BaseStream) {
        value = value.dict;
      }
      if (value instanceof Dict) {
        attributes.push(value);
        continue;
      }
      if (!Array.isArray(value)) {
        continue;
      }

      // Process entries in source order. Attribute arrays may interleave
      // attribute objects and revision numbers.
      for (let i = value.length - 1; i >= 0; i--) {
        if (!Number.isInteger(value[i])) {
          pending.push(value[i]);
        }
      }
    }
  }

  get attributes() {
    const attributes = [];

    const classes = this.dict.getArray("C");
    if (classes !== undefined) {
      const classMap = this.tree.rootDict?.get("ClassMap");
      if (classMap instanceof Dict) {
        // Class names may be interleaved with revision numbers.
        for (const className of Array.isArray(classes) ? classes : [classes]) {
          if (className instanceof Name) {
            this.#collectAttributes(
              classMap.getRaw(className.name),
              attributes
            );
          }
        }
      }
    }

    // Explicit attributes take precedence over attributes from a class.
    this.#collectAttributes(this.dict.getRaw("A"), attributes);

    return shadow(this, "attributes", attributes);
  }

  get tableAttributes() {
    const { role } = this;
    if (role !== "Table" && role !== "TH" && role !== "TD") {
      return null;
    }

    const map = new Map();
    for (const attributes of this.attributes) {
      if (!isName(attributes.get("O"), "Table")) {
        continue;
      }

      if (role === "Table") {
        if (attributes.has("Summary")) {
          const summary = attributes.get("Summary");
          if (typeof summary === "string" && summary) {
            map.set("summary", stringToPDFString(summary));
          } else {
            map.delete("summary");
          }
        }
        continue;
      }

      for (const [key, name] of TABLE_SPAN_ATTRIBUTES) {
        if (!attributes.has(key)) {
          continue;
        }
        const value = attributes.get(key);
        if (Number.isInteger(value) && value > 1) {
          map.set(name, value);
        } else {
          // Omit default and invalid values, clearing any earlier class value.
          map.delete(name);
        }
      }

      if (attributes.has("Headers")) {
        map.delete("headers");
        const headers = attributes.getArray("Headers");
        if (Array.isArray(headers)) {
          const ids = headers
            .filter(header => typeof header === "string")
            .map(stringToPDFString);
          if (ids.length > 0) {
            map.set("headers", ids);
          }
        }
      }

      if (role === "TH" && attributes.has("Scope")) {
        map.delete("scope");
        const scope = attributes.get("Scope");
        if (
          scope instanceof Name &&
          ["Row", "Column", "Both"].includes(scope.name)
        ) {
          map.set("scope", scope.name);
        }
      }

      if (role === "TH" && attributes.has("Short")) {
        map.delete("short");
        const short = attributes.get("Short");
        if (typeof short === "string" && short) {
          map.set("short", stringToPDFString(short));
        }
      }
    }
    return map.size ? map : null;
  }

  parseKids() {
    let pageObjId = null;
    const objRef = this.dict.getRaw("Pg");
    if (objRef instanceof Ref) {
      pageObjId = objRef.toString();
    }
    const kids = this.dict.get("K");
    if (Array.isArray(kids)) {
      for (const kid of kids) {
        const element = this.parseKid(pageObjId, this.xref.fetchIfRef(kid));
        if (element) {
          this.kids.push(element);
        }
      }
    } else {
      const element = this.parseKid(pageObjId, kids);
      if (element) {
        this.kids.push(element);
      }
    }
  }

  parseKid(pageObjId, kid) {
    // A direct link to content, the integer is an mcid.
    if (Number.isInteger(kid)) {
      if (this.tree.pageDict.objId !== pageObjId) {
        return null;
      }

      return new StructElement({
        type: StructElementType.PAGE_CONTENT,
        mcid: kid,
        pageObjId,
      });
    }

    if (!(kid instanceof Dict)) {
      return null;
    }

    const pageRef = kid.getRaw("Pg");
    if (pageRef instanceof Ref) {
      pageObjId = pageRef.toString();
    }

    const type = kid.get("Type") instanceof Name ? kid.get("Type").name : null;
    if (type === "MCR") {
      if (this.tree.pageDict.objId !== pageObjId) {
        return null;
      }
      const kidRef = kid.getRaw("Stm");
      return new StructElement({
        type: StructElementType.STREAM_CONTENT,
        refObjId: kidRef instanceof Ref ? kidRef.toString() : null,
        pageObjId,
        mcid: kid.get("MCID"),
      });
    }

    if (type === "OBJR") {
      if (this.tree.pageDict.objId !== pageObjId) {
        return null;
      }
      const kidRef = kid.getRaw("Obj");
      return new StructElement({
        type: StructElementType.OBJECT,
        refObjId: kidRef instanceof Ref ? kidRef.toString() : null,
        pageObjId,
      });
    }

    return new StructElement({
      type: StructElementType.ELEMENT,
      dict: kid,
    });
  }
}

class StructElement {
  constructor({
    type,
    dict = null,
    mcid = null,
    pageObjId = null,
    refObjId = null,
  }) {
    this.type = type;
    this.dict = dict;
    this.mcid = mcid;
    this.pageObjId = pageObjId;
    this.refObjId = refObjId;
    this.parentNode = null;
  }
}

class StructTreePage {
  #formStructParents = new Map();

  constructor(structTreeRoot, pageDict) {
    this.root = structTreeRoot;
    this.xref = structTreeRoot?.xref ?? null;
    this.rootDict = structTreeRoot?.dict ?? null;
    this.pageDict = pageDict;
    this.nodes = [];
  }

  /**
   * Collect all the objects (i.e. tag) that are part of the page and return a
   * map of the structure element id to the object reference.
   * @param {Ref} pageRef
   * @returns {Map<number, Ref>}
   */
  collectObjects(pageRef) {
    if (!this.root || !this.rootDict || !(pageRef instanceof Ref)) {
      return null;
    }

    const parentTree = this.rootDict.get("ParentTree");
    if (!parentTree) {
      return null;
    }
    const ids = this.root.structParentIds?.get(pageRef);
    if (!ids) {
      return null;
    }

    const map = new Map();
    const numberTree = new NumberTree(parentTree, this.xref);

    for (const [elemId] of ids) {
      const obj = numberTree.getRaw(elemId);
      if (obj instanceof Ref) {
        map.set(elemId, obj);
      }
    }
    return map;
  }

  /**
   * Collect the /StructParents of the form XObjects in the page's resources:
   * MCIDs are local to their own content stream.
   * @param {Dict} resources
   * @param {RefSet} [visited]
   * @param {number} [level]
   */
  #collectFormStructParents(resources, visited = new RefSet(), level = 0) {
    if (!(resources instanceof Dict)) {
      return;
    }
    if (level > MAX_DEPTH) {
      warn("StructTree MAX_DEPTH reached.");
      return;
    }
    const xobjs = resources.get("XObject");
    if (!(xobjs instanceof Dict)) {
      return;
    }
    for (const ref of xobjs.getRawValues()) {
      if (!(ref instanceof Ref) || visited.has(ref)) {
        continue;
      }
      visited.put(ref);
      try {
        const stream = this.xref.fetch(ref);
        if (
          !(stream instanceof BaseStream) ||
          !isName(stream.dict.get("Subtype"), "Form")
        ) {
          continue;
        }
        const id = stream.dict.get("StructParents");
        if (Number.isInteger(id)) {
          this.#formStructParents.set(ref.toString(), id);
        }
        this.#collectFormStructParents(
          stream.dict.get("Resources"),
          visited,
          level + 1
        );
      } catch (ex) {
        if (ex instanceof MissingDataException) {
          throw ex;
        }
        warn(`StructTree: ignoring XObject ${ref}: "${ex}".`);
      }
    }
  }

  parse(pageRef, resources = null) {
    if (!this.root || !this.rootDict || !(pageRef instanceof Ref)) {
      return;
    }

    this.#collectFormStructParents(resources);
    const { parentTree } = this.root;
    if (!parentTree) {
      this.#parseWithoutParentTree(pageRef);
      return;
    }
    const id = this.pageDict.get("StructParents");
    const contentIds = new Set(this.#formStructParents.values());
    if (Number.isInteger(id)) {
      contentIds.add(id);
    }

    const map = new Map();

    for (const contentId of contentIds) {
      const parentArray = parentTree.get(contentId);
      if (Array.isArray(parentArray)) {
        for (const ref of parentArray) {
          if (ref instanceof Ref) {
            this.addNode(
              this.xref.fetch(ref),
              map,
              0,
              /* mustHavePageContent = */ contentId !== id
            );
          }
        }
      }
    }

    const ids = this.root.structParentIds?.get(pageRef);
    if (!ids) {
      return;
    }
    for (const [elemId, type, objId] of ids) {
      const obj = parentTree.get(elemId);
      if (!obj) {
        continue;
      }
      const elem = this.addNode(this.xref.fetchIfRef(obj), map);
      if (!elem || !objId) {
        continue;
      }
      // Match the annotation by object reference because its structure
      // element may have other children.
      for (const kid of elem.kids) {
        if (kid.type === StructElementType.OBJECT && kid.refObjId === objId) {
          kid.type = type;
        }
      }
    }
  }

  addNode(dict, map, level = 0, mustHavePageContent = false) {
    if (level > MAX_DEPTH) {
      warn("StructTree MAX_DEPTH reached.");
      return null;
    }
    if (!(dict instanceof Dict)) {
      return null;
    }

    if (map.has(dict)) {
      return map.get(dict);
    }

    const element = new StructElementNode(this, dict);
    // Form resources can be shared by several pages. Only add their content
    // parents when at least one of their content items belongs to this page.
    // parseKids already filters content items using their effective /Pg.
    if (
      mustHavePageContent &&
      !element.kids.some(
        kid =>
          kid.type === StructElementType.PAGE_CONTENT ||
          kid.type === StructElementType.STREAM_CONTENT
      )
    ) {
      return null;
    }
    map.set(dict, element);
    switch (element.role) {
      case "L":
      case "LBody":
      case "LI":
      case "Table":
      case "THead":
      case "TBody":
      case "TFoot":
      case "TR": {
        // Always collect all child nodes of lists and tables, even empty ones
        for (const kid of element.kids) {
          if (kid.type === StructElementType.ELEMENT) {
            this.addNode(kid.dict, map, level - 1);
          }
        }
      }
    }

    const parent = dict.get("P");

    if (
      !(parent instanceof Dict) ||
      isName(parent.get("Type"), "StructTreeRoot")
    ) {
      if (!this.addTopLevelNode(dict, element)) {
        map.delete(dict);
      }
      return element;
    }

    const parentNode = this.addNode(parent, map, level + 1);
    if (!parentNode) {
      return element;
    }
    let save = false;
    for (const kid of parentNode.kids) {
      if (kid.type === StructElementType.ELEMENT && kid.dict === dict) {
        kid.parentNode = element;
        save = true;
      }
    }
    if (!save) {
      map.delete(dict);
    }
    return element;
  }

  addTopLevelNode(dict, element) {
    const index = this.root.getKidPosition(dict.objId);
    if (isNaN(index)) {
      return false;
    }
    if (index !== -1) {
      this.nodes[index] = element;
    }
    return true;
  }

  #parseWithoutParentTree(pageRef) {
    const elements = this.root.getElementsForPage(pageRef);
    if (!elements) {
      return;
    }

    const annotationRefs = new RefSet();
    const annots = this.pageDict.get("Annots");
    if (Array.isArray(annots)) {
      for (const ref of annots) {
        if (ref instanceof Ref) {
          annotationRefs.put(ref);
        }
      }
    }

    const map = new Map();
    for (const dict of elements) {
      const elem = this.addNode(dict, map);
      if (!elem) {
        continue;
      }
      for (const kid of elem.kids) {
        if (
          kid.type === StructElementType.OBJECT &&
          kid.refObjId &&
          annotationRefs.has(kid.refObjId)
        ) {
          kid.type = StructElementType.ANNOTATION;
        }
      }
    }
  }

  /**
   * Convert the tree structure into a simplified object literal that can
   * be sent to the main thread.
   * @returns {object}
   */
  get serializable() {
    const formStructParents = this.#formStructParents;
    function nodeToSerializable(node, parent, level = 0) {
      if (level > MAX_DEPTH) {
        warn("StructTree too deep to be fully serialized.");
        return;
      }
      const obj = Object.create(null);
      obj.role = node.role;
      obj.children = [];
      parent.children.push(obj);
      let alt = node.dict.get("Alt");
      if (typeof alt !== "string") {
        alt = node.dict.get("ActualText");
      }
      if (typeof alt === "string") {
        obj.alt = stringToPDFString(alt);
      }

      // Note that this must not be called `id`, since that name is already
      // used, with a different meaning, on the content/object/annotation
      // children below.
      const structId = node.dict.get("ID");
      if (obj.role === "TH" && typeof structId === "string" && structId) {
        obj.structId = stringToPDFString(structId);
      }
      node.tableAttributes?.forEach((val, key) => {
        obj[key] = val;
      });

      if (obj.role === "Formula") {
        try {
          const { mathML } = node;
          if (mathML) {
            obj.mathML = mathML;
          }
        } catch (ex) {
          if (ex instanceof MissingDataException) {
            throw ex;
          }
          warn(`Ignoring mathML: "${ex}".`);
        }
      }

      let bbox = null,
        size = null;
      for (const a of node.attributes) {
        bbox = lookupNormalRect(a.getArray("BBox"), bbox);
        const width = a.get("Width");
        const height = a.get("Height");
        if (
          typeof width === "number" &&
          width > 0 &&
          typeof height === "number" &&
          height > 0
        ) {
          size = [0, 0, width, height];
        }
      }
      // Prefer BBox because Width and Height cannot recover its position.
      if (bbox || size) {
        obj.bbox = bbox ?? size;
      }
      // TODO: If the bbox is not available, we should try to get it from
      // the content stream.
      // For example when rendering on the canvas the commands between the
      // beginning and the end of the marked-content sequence, we can
      // compute the overall bbox.

      const lang = node.dict.get("Lang");
      if (typeof lang === "string") {
        obj.lang = stringToPDFString(lang);
      }

      for (const kid of node.kids) {
        const kidElement =
          kid.type === StructElementType.ELEMENT ? kid.parentNode : null;
        if (kidElement) {
          nodeToSerializable(kidElement, obj, level + 1);
          continue;
        } else if (
          kid.type === StructElementType.PAGE_CONTENT ||
          kid.type === StructElementType.STREAM_CONTENT
        ) {
          const scope = formStructParents.has(kid.refObjId)
            ? `_x${kid.refObjId}`
            : "";
          obj.children.push({
            type: "content",
            id: `p${kid.pageObjId}${scope}_mc${kid.mcid}`,
          });
        } else if (kid.type === StructElementType.OBJECT) {
          obj.children.push({
            type: "object",
            id: kid.refObjId,
          });
        } else if (kid.type === StructElementType.ANNOTATION) {
          obj.children.push({
            type: "annotation",
            id: `${AnnotationPrefix}${kid.refObjId}`,
          });
        }
      }
    }

    const root = Object.create(null);
    root.children = [];
    root.role = "Root";
    for (const child of this.nodes) {
      if (!child) {
        continue;
      }
      nodeToSerializable(child, root);
    }
    return root;
  }
}

export { StructTreePage, StructTreeRoot };
