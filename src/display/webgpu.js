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

import { FeatureTest } from "../shared/util.js";

// WGSL shader for Gouraud-shaded triangle mesh rasterization.
// Vertices arrive in PDF content-space coordinates; the vertex shader
// applies the affine transform supplied via a uniform buffer to map them
// to NDC (X: -1..1 left→right, Y: -1..1 bottom→top).
// Colors are delivered as unorm8x4 (r,g,b,_) and passed through as-is.
// With a color map, positions in it are delivered as float32 instead, and the
// colors are looked up for each fragment.
const MESH_WGSL = /* wgsl */ `
struct Uniforms {
  offsetX      : f32,
  offsetY      : f32,
  scaleX       : f32,
  scaleY       : f32,
  paddedWidth  : f32,
  paddedHeight : f32,
  borderSize   : f32,
  _pad         : f32,
};

@group(0) @binding(0) var<uniform> u : Uniforms;

struct VertexInput {
  @location(0) position : vec2<f32>,
  @location(1) color    : vec4<f32>,
};

struct VertexOutput {
  @builtin(position) position : vec4<f32>,
  @location(0)       color    : vec3<f32>,
};

fn toNDC(position : vec2<f32>) -> vec4<f32> {
  let cx = (position.x + u.offsetX) * u.scaleX;
  let cy = (position.y + u.offsetY) * u.scaleY;
  return vec4<f32>(
    ((cx + u.borderSize) / u.paddedWidth) * 2.0 - 1.0,
    1.0 - ((cy + u.borderSize) / u.paddedHeight) * 2.0,
    0.0,
    1.0
  );
}

@vertex
fn vs_main(in : VertexInput) -> VertexOutput {
  var out : VertexOutput;
  out.position = toNDC(in.position);
  out.color = in.color.rgb;
  return out;
}

@fragment
fn fs_main(in : VertexOutput) -> @location(0) vec4<f32> {
  return vec4<f32>(in.color, 1.0);
}

@group(0) @binding(1) var<storage, read> colorMap : array<u32>;

struct ColorMapVertexInput {
  @location(0) position : vec2<f32>,
  @location(1) value    : f32,
};

struct ColorMapVertexOutput {
  @builtin(position) position : vec4<f32>,
  @location(0)       value    : f32,
};

@vertex
fn vs_color_map(in : ColorMapVertexInput) -> ColorMapVertexOutput {
  var out : ColorMapVertexOutput;
  out.position = toNDC(in.position);
  out.value = in.value;
  return out;
}

@fragment
fn fs_color_map(in : ColorMapVertexOutput) -> @location(0) vec4<f32> {
  let maxIndex = f32(arrayLength(&colorMap) - 1u);
  let index = u32(round(clamp(in.value, 0.0, 1.0) * maxIndex));
  return vec4<f32>(unpack4x8unorm(colorMap[index]).rgb, 1.0);
}
`;

// Small meshes are faster to rasterize on the CPU (bug 2030745).
const MAX_CPU_VERTEX_COUNT = 16 * 3;

let initializationStarted = false;
let meshRenderer = null;

async function initializeMeshRenderer() {
  const gpu = globalThis.navigator?.gpu;
  if (!gpu || !FeatureTest.isOffscreenCanvasSupported) {
    return;
  }
  try {
    const adapter = await gpu.requestAdapter();
    if (!adapter) {
      return;
    }
    const device = await adapter.requestDevice();
    const format = gpu.getPreferredCanvasFormat();
    const shaderModule = device.createShaderModule({ code: MESH_WGSL });
    const [pipeline, colorMapPipeline] = await Promise.all([
      createMeshPipeline(device, format, shaderModule),
      createMeshPipeline(
        device,
        format,
        shaderModule,
        /* hasColorMap = */ true
      ),
    ]);
    meshRenderer = { device, format, pipeline, colorMapPipeline };
    device.lost.then(() => {
      meshRenderer = null;
    });
  } catch {
    // Meshes can still be rasterized in software.
  }
}

function createMeshPipeline(device, format, shaderModule, hasColorMap = false) {
  return device.createRenderPipelineAsync({
    layout: "auto",
    vertex: {
      module: shaderModule,
      entryPoint: hasColorMap ? "vs_color_map" : "vs_main",
      buffers: [
        {
          // Buffer 0: PDF content-space coords, 2 × float32 per vertex.
          arrayStride: 2 * 4,
          attributes: [{ shaderLocation: 0, offset: 0, format: "float32x2" }],
        },
        {
          // Buffer 1: vertex colors, 4 × unorm8 per vertex (r, g, b, _), or
          // positions in the color map, 1 × float32 per vertex.
          arrayStride: 4,
          attributes: [
            {
              shaderLocation: 1,
              offset: 0,
              format: hasColorMap ? "float32" : "unorm8x4",
            },
          ],
        },
      ],
    },
    fragment: {
      module: shaderModule,
      entryPoint: hasColorMap ? "fs_color_map" : "fs_main",
      // Use the canvas-preferred format so the OffscreenCanvas swapchain
      // and the pipeline output format always agree.
      targets: [{ format }],
    },
    primitive: { topology: "triangle-list" },
  });
}

/**
 * Start WebGPU setup on the first eligible draw. Return null to use software
 * rasterization while setup is pending or WebGPU is unavailable.
 * @param {number} vertexCount
 * @param {object} context - Vertex coordinates, colors, optional color map, and
 *   affine transform.
 * @param {Uint8Array|null} backgroundColor - RGB values or null.
 * @param {number} paddedWidth
 * @param {number} paddedHeight
 * @param {number} borderSize
 * @returns {ImageBitmap | null}
 */
function drawMeshWithGPU(
  vertexCount,
  context,
  backgroundColor,
  paddedWidth,
  paddedHeight,
  borderSize
) {
  if (vertexCount <= MAX_CPU_VERTEX_COUNT) {
    return null;
  }
  if (!meshRenderer) {
    if (!initializationStarted) {
      initializationStarted = true;
      initializeMeshRenderer();
    }
    return null;
  }

  const { coords, colors, colorMap, offsetX, offsetY, scaleX, scaleY } =
    context;
  const { device, format } = meshRenderer;
  const pipeline = colorMap
    ? meshRenderer.colorMapPipeline
    : meshRenderer.pipeline;
  // The canvas covers the full padded area so the border is naturally clear.
  const offscreen = new OffscreenCanvas(paddedWidth, paddedHeight);
  const gpuCtx = offscreen.getContext("webgpu");
  if (!gpuCtx) {
    return null;
  }
  gpuCtx.configure({
    device,
    format,
    // "premultiplied" allows fully transparent border pixels when there is
    // no backgroundColor; "opaque" is slightly more efficient otherwise.
    alphaMode: backgroundColor ? "opaque" : "premultiplied",
  });

  const vertexBufferUsage = GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST;
  const posBuffer = device.createBuffer({
    size: coords.byteLength,
    usage: vertexBufferUsage,
  });
  device.queue.writeBuffer(posBuffer, 0, coords);

  const colBuffer = device.createBuffer({
    size: colors.byteLength,
    usage: vertexBufferUsage,
  });
  device.queue.writeBuffer(colBuffer, 0, colors);

  const uniforms = new Float32Array([
    offsetX,
    offsetY,
    scaleX,
    scaleY,
    paddedWidth,
    paddedHeight,
    borderSize,
    0, // padding to 32 bytes
  ]);
  const uniformBuffer = device.createBuffer({
    size: uniforms.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(uniformBuffer, 0, uniforms);

  const entries = [{ binding: 0, resource: { buffer: uniformBuffer } }];
  let colorMapBuffer = null;
  if (colorMap) {
    colorMapBuffer = device.createBuffer({
      size: colorMap.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(colorMapBuffer, 0, colorMap);
    entries.push({ binding: 1, resource: { buffer: colorMapBuffer } });
  }
  const bindGroup = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries,
  });

  const clearValue = backgroundColor
    ? {
        r: backgroundColor[0] / 255,
        g: backgroundColor[1] / 255,
        b: backgroundColor[2] / 255,
        a: 1,
      }
    : { r: 0, g: 0, b: 0, a: 0 };

  const commandEncoder = device.createCommandEncoder();
  const renderPass = commandEncoder.beginRenderPass({
    colorAttachments: [
      {
        view: gpuCtx.getCurrentTexture().createView(),
        clearValue,
        loadOp: "clear",
        storeOp: "store",
      },
    ],
  });
  renderPass.setPipeline(pipeline);
  renderPass.setBindGroup(0, bindGroup);
  renderPass.setVertexBuffer(0, posBuffer);
  renderPass.setVertexBuffer(1, colBuffer);
  renderPass.draw(vertexCount);
  renderPass.end();

  device.queue.submit([commandEncoder.finish()]);
  posBuffer.destroy();
  colBuffer.destroy();
  uniformBuffer.destroy();
  colorMapBuffer?.destroy();

  // Present the current GPU frame and capture it as an ImageBitmap.
  // The browser flushes all pending GPU commands before returning, so this
  // is synchronous from the JavaScript perspective.  The ImageBitmap is
  // GPU-resident; drawing it onto a 2D canvas is a GPU-to-GPU blit.
  return offscreen.transferToImageBitmap();
}

export { drawMeshWithGPU };
