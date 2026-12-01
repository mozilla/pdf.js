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

import {
  $content,
  $getChildren,
  $nodeName,
  $setValue,
  $uid,
} from "./symbol_utils.js";
import { makeArr, stringToUTF8String } from "../../shared/util.js";
import {
  SimpleDOMNode,
  SimpleXMLParser,
  XMLParserBase,
} from "../xml_parser.js";
import { encodeToXmlString } from "../core_utils.js";
import { NamespaceIds } from "./namespaces.js";
import { Text } from "./template.js";

// The saved form checksum covers the template and datasets packets, in that
// order. Adobe writes both with XML markup split over multiple lines. Ignore
// formatting within tags, expand empty tags, and keep character data verbatim.
class PacketWriter extends XMLParserBase {
  constructor() {
    super();
    this.buffer = [];
  }

  _resolveEntities(s) {
    return s;
  }

  onBeginElement(name, attributes, isEmpty) {
    this.buffer.push("<", name);
    for (const { name: key, value } of attributes) {
      this.buffer.push(" ", key, '="', value, '"');
    }
    this.buffer.push(">");
    if (isEmpty) {
      this.onEndElement(name);
    }
  }

  onEndElement(name) {
    this.buffer.push("</", name.trimEnd(), ">");
  }

  onText(text) {
    this.buffer.push(text);
  }

  onPi(name, value) {
    this.buffer.push("<?", name, value ? " " : "", value, "?>");
  }

  onComment(text) {
    this.buffer.push("<!--", text, "-->");
  }

  onCdata(text) {
    this.buffer.push("<![CDATA[", text, "]]>");
  }

  onError() {
    this.invalid = true;
  }

  static write(xml) {
    const writer = new PacketWriter();
    writer.parseXml(xml.trim());
    return writer.invalid ? null : writer.buffer.join("");
  }
}

async function getChecksum(template, datasets) {
  const normalized = PacketWriter.write(datasets);
  if (normalized === null || !globalThis.crypto?.subtle) {
    return null;
  }
  const bytes = new TextEncoder().encode(template + normalized);
  return new Uint8Array(await crypto.subtle.digest("SHA-1", bytes)).toBase64();
}

// Keep the source ranges of the fields. The saved form can contain other
// state, including processing instructions, which must survive a save.
class FormPacketParser extends SimpleXMLParser {
  constructor() {
    super({ hasAttributes: true });
    this.namespaces = [new Map()];
  }

  onBeginElement(name, attributes, isEmpty, start, end) {
    const node = super.onBeginElement(name, attributes, isEmpty);
    node.start = start;
    node.end = end;
    this.rootTagEnd ??= end;

    let prefixes = this.namespaces.at(-1);
    const declarations = attributes.filter(
      attr => attr.name === "xmlns" || attr.name.startsWith("xmlns:")
    );
    if (declarations.length) {
      prefixes = new Map(prefixes);
      for (const { name: key, value } of declarations) {
        prefixes.set(key.slice(6), value);
      }
    }
    const colon = name.indexOf(":");
    const prefix = colon < 0 ? "" : name.slice(0, colon);
    if (NamespaceIds.form.check(prefixes.get(prefix) || "")) {
      node.formName = name.slice(colon + 1);
    }
    if (!isEmpty) {
      this.namespaces.push(prefixes);
    }
  }

  onEndElement(name, start, end) {
    const node = super.onEndElement(name);
    this.namespaces.pop();
    if (node) {
      node.end = end;
    }
  }

  onText(text) {
    if (this._stack.length) {
      this.onCdata(text);
    }
  }
}

function attribute(node, name) {
  return node.attributes?.find(attr => attr.name === name);
}

class FormState {
  #fields = new Map();

  static async restore(data, form) {
    const saved = data.get("form");
    if (
      !saved ||
      form.subform?.children[0]?.restoreState !== "auto" ||
      !data.has("template") ||
      !data.has("datasets")
    ) {
      return null;
    }
    const parser = new FormPacketParser();
    const xml = parser.parseFromString(saved);
    const root = xml?.documentElement;
    if (root?.formName !== "form") {
      return null;
    }
    const checksum = attribute(root, "checksum");
    if (!checksum?.value) {
      return null;
    }
    const template = PacketWriter.write(data.get("template"));
    if (
      template === null ||
      (await getChecksum(template, data.get("datasets"))) !== checksum.value
    ) {
      return null;
    }
    const state = new FormState(form, root, template, saved, parser.rootTagEnd);
    return state.#fields.size ? state : null;
  }

  constructor(form, root, template, savedXml, rootTagEnd) {
    this.savedXml = savedXml;
    this.rootTagEnd = rootTagEnd;
    this.root = root;
    this.template = template;

    // The state tree can be sparse and its children need not be in template
    // order. Repeated instances with the same name are saved in instance order.
    const stack = [[form, root]];
    while (stack.length) {
      const [node, saved] = stack.pop();
      if (node[$nodeName] === "field") {
        if (node.bind?.match === "none") {
          const value = saved.children.find(
            child => child.formName === "value"
          );
          const text = value?.children.find(child => child.formName === "text");
          if (
            text &&
            text.children.every(child => child.nodeName === "#text")
          ) {
            const fieldValue = new Text({});
            fieldValue[$content] = text.textContent;
            node[$setValue](fieldValue);
            this.#fields.set(node[$uid], text);
          }
        }
        continue;
      }
      const byName = new Map();
      for (const child of node[$getChildren]().toReversed()) {
        const key = child[$nodeName] + ":" + (child.name || "");
        byName.getOrInsertComputed(key, makeArr).push(child);
      }
      const savedByName = new Map();
      for (const child of saved.children) {
        if (!child.formName) {
          continue;
        }
        const key =
          child.formName + ":" + (attribute(child, "name")?.value || "");
        savedByName.getOrInsertComputed(key, makeArr).push(child);
      }
      for (const [key, savedChildren] of savedByName) {
        const children = byName.get(key);
        // If a repeated instance is missing, its ordinal is ambiguous.
        if (children?.length === savedChildren.length) {
          for (const child of savedChildren) {
            stack.push([children.pop(), child]);
          }
        }
      }
    }
  }

  async serialize(datasets, storage) {
    const checksum = await getChecksum(
      this.template,
      stringToUTF8String(datasets)
    );
    if (!checksum) {
      return null;
    }
    const edits = [];
    // Preserve the rest of the form packet as written, including whitespace,
    // namespaces and processing instructions.
    const opening = [`<${this.root.nodeName}`];
    for (const { name, value } of this.root.attributes) {
      opening.push(
        ` ${name}="${encodeToXmlString(name === "checksum" ? checksum : value)}"`
      );
    }
    opening.push(">");
    edits.push([this.root.start, this.rootTagEnd, opening.join("")]);
    for (const [uid, text] of this.#fields) {
      const value = storage.get(uid)?.value;
      if (typeof value === "string") {
        const replacement = new SimpleDOMNode(text.nodeName, value);
        replacement.attributes = text.attributes;
        const buffer = [];
        replacement.dump(buffer);
        edits.push([text.start, text.end, buffer.join("")]);
      }
    }
    edits.sort((a, b) => a[0] - b[0]);
    const result = [];
    let position = 0;
    for (const [start, end, xml] of edits) {
      result.push(this.savedXml.slice(position, start), xml);
      position = end;
    }
    result.push(this.savedXml.slice(position));
    return result.join("");
  }
}

export { FormState };
