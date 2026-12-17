import { readFile } from "node:fs/promises";
import { assertQwenNaturalPrompt } from "./modelProfiles.ts";
import { assertDirectReferenceWorkflowNodeClasses } from "../core/processingRoute.ts";

export type ComfyWorkflowNode = {
  class_type: string;
  inputs: Record<string, unknown>;
};

export type ComfyWorkflowDefinition = {
  meta: {
    id: string;
    version: number;
    purpose: string;
    checkpoint: string;
    denoise: number;
    steps: number;
    cfg: number;
    sampler: string;
    scheduler: string;
    maxGenerationPixels: number;
    dimensionAlignment?: number;
    bindings: {
      image: string;
      positive: string;
      negative: string;
      width: string;
      height: string;
      seed: string;
      denoise: string;
      mask?: string;
      imageInput?: string;
      positiveInput?: string;
      negativeInput?: string;
      resolutionInput?: string;
    };
    family?: 'qwen-image-2.1';
    outputNodeId: string;
  };
  prompt: Record<string, ComfyWorkflowNode>;
};

export type ComfyWorkflowInput = {
  image: string;
  mask?: string;
  positive: string;
  negative?: string;
  seed?: number;
  width?: number;
  height?: number;
  denoise?: number;
};

export function assertComfyWorkflow(workflow: ComfyWorkflowDefinition): void {
  if (!workflow || !workflow.meta || !workflow.prompt || typeof workflow.prompt !== "object") {
    throw new Error("Invalid ComfyUI workflow: expected meta and prompt");
  }
  const { meta } = workflow;
  const qwenWorkflow = meta.id === "qwen-image-2.1-direct-v1";
  const sceneWorkflow = meta.id === "product-scene-variants-v1" || meta.id === "product-scene-variants-v2";
  if ((!qwenWorkflow && meta.id !== "product-fidelity-v1" && !sceneWorkflow) || meta.version < 1) {
    throw new Error("Invalid product workflow metadata");
  }
  if (qwenWorkflow && meta.family !== 'qwen-image-2.1') throw new Error('Qwen workflow family metadata is required');
  if (meta.dimensionAlignment !== undefined && meta.dimensionAlignment !== 2 && meta.dimensionAlignment !== 8) {
    throw new Error("Product workflow dimensionAlignment must be 2 or 8");
  }
  const maxDenoise = qwenWorkflow ? 1 : sceneWorkflow ? 0.90 : 0.35;
  if (!Number.isFinite(meta.denoise) || meta.denoise < 0 || meta.denoise > maxDenoise) {
    throw new Error("Product workflow denoise must be between 0 and " + maxDenoise);
  }
  const maxSteps = qwenWorkflow ? 50 : 20;
  if (!Number.isInteger(meta.steps) || meta.steps < 1 || meta.steps > maxSteps) {
    throw new Error("Product workflow steps must be between 1 and " + maxSteps);
  }
  if (!Number.isInteger(meta.maxGenerationPixels) || meta.maxGenerationPixels < 4) {
    throw new Error("maxGenerationPixels must be an integer of at least 4");
  }
  const requiredNodes = new Set<string>([
    ...Object.entries(meta.bindings)
      .filter(([key, id]) => !key.endsWith('Input') && typeof id === 'string')
      .map(([, id]) => id as string),
    meta.outputNodeId,
  ]);
  for (const id of requiredNodes) {
    const node = workflow.prompt[id];
    if (!node || typeof node.class_type !== "string" || !node.inputs || typeof node.inputs !== "object") {
      throw new Error(`Invalid ComfyUI workflow node: ${id}`);
    }
  }
  if (qwenWorkflow) {
    const image = workflow.prompt[meta.bindings.image]!;
    const encoder = workflow.prompt[meta.bindings.positive]!;
    const sampler = workflow.prompt[meta.bindings.seed]!;
    const output = workflow.prompt[meta.outputNodeId]!;
    const unet = Object.values(workflow.prompt).find((node) => node.class_type === 'UnetLoaderGGUF');
    const clip = Object.values(workflow.prompt).find((node) => node.class_type === 'CLIPLoaderGGUF');
    const vae = Object.values(workflow.prompt).find((node) => node.class_type === 'VAELoader');
    const samplerId = meta.bindings.seed;
    if (image.class_type !== 'LoadImage' || encoder.class_type !== 'TextEncodeQwenImage21'
      || workflow.prompt[meta.bindings.negative] !== encoder || sampler.class_type !== 'KSampler'
      || output.class_type !== 'SaveImage' || !unet || !clip || !vae) {
      throw new Error('Qwen workflow requires LoadImage, TextEncodeQwenImage21, GGUF UNet/CLIP, VAE, KSampler and SaveImage nodes');
    }
    const imageInput = meta.bindings.imageInput ?? 'images.image_1';
    const positiveInput = meta.bindings.positiveInput ?? 'prompt';
    const negativeInput = meta.bindings.negativeInput ?? 'negative_prompt';
    const resolutionInput = meta.bindings.resolutionInput ?? 'resolution';
    if (typeof encoder.inputs[positiveInput] !== 'string' || typeof encoder.inputs[negativeInput] !== 'string'
      || !sameConnection(encoder.inputs[imageInput], meta.bindings.image)
      || !sameConnection(encoder.inputs.clip, Object.keys(workflow.prompt).find((id) => workflow.prompt[id] === clip)!)
      || !sameConnection(encoder.inputs.vae, Object.keys(workflow.prompt).find((id) => workflow.prompt[id] === vae)!)
      || !Number.isInteger(encoder.inputs[resolutionInput])) {
      throw new Error('Qwen text encoder prompt, source image, CLIP, VAE or resolution bindings are invalid');
    }
    if (!sameConnection(sampler.inputs.model, Object.keys(workflow.prompt).find((id) => workflow.prompt[id] === unet)!)
      || !sameConnection(sampler.inputs.positive, meta.bindings.positive)
      || !sameConnection(sampler.inputs.negative, meta.bindings.negative, 1)
      || !sameConnection(output.inputs.images, Object.keys(workflow.prompt).find((id) => workflow.prompt[id]?.class_type === 'VAEDecode')!)) {
      throw new Error('Qwen sampler/output graph is not connected to the validated text encoder and model');
    }
    assertDirectReferenceWorkflowNodeClasses(
      Object.values(workflow.prompt)
        .map((node) => node.class_type)
        .filter((classType): classType is string => typeof classType === 'string'),
    );
    if (!samplerId) throw new Error('Qwen sampler binding is missing');
    return;
  }
  if (sceneWorkflow) {
    const maskBinding = meta.bindings.mask;
    if (!maskBinding || workflow.prompt[maskBinding]?.class_type !== "LoadImage") {
      throw new Error("Scene workflow requires a mask binding to a LoadImage node");
    }
    const entries = Object.entries(workflow.prompt);
    const encoders = entries.filter(([, node]) => node.class_type === "VAEEncodeForInpaint");
    const maskNodes = entries.filter(([, node]) => node.class_type === "ImageToMask");
    if (encoders.length !== 1 || maskNodes.length !== 1) {
      throw new Error("Scene workflow requires exactly one VAEEncodeForInpaint and one ImageToMask node");
    }
    const [encoderId, encoder] = encoders[0]!;
    const [maskNodeId, maskNode] = maskNodes[0]!;
    const sampler = workflow.prompt[meta.bindings.seed];
    if (sampler?.class_type !== "KSampler" || !sameConnection(sampler.inputs.latent_image, encoderId)) {
      throw new Error("Scene workflow KSampler latent must come from VAEEncodeForInpaint");
    }
    if (!sameConnection(encoder.inputs.mask, maskNodeId)) {
      throw new Error("Scene workflow inpaint mask must come from ImageToMask");
    }
    if (maskNode.inputs.channel !== "red" || !sameConnection(maskNode.inputs.image, maskBinding)) {
      throw new Error("Scene workflow ImageToMask must read the red channel of the bound mask image");
    }
    if (!sameConnection(encoder.inputs.pixels, meta.bindings.width)) {
      throw new Error("Scene workflow inpaint pixels must come from the bound ImageScale node");
    }
  }
}

function sameConnection(value: unknown, nodeId: string, outputIndex = 0): boolean {
  return Array.isArray(value) && value.length === 2 && value[0] === nodeId && value[1] === outputIndex;
}

export function parseComfyWorkflow(bytes: string | Uint8Array): ComfyWorkflowDefinition {
  const workflow = JSON.parse(typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8")) as ComfyWorkflowDefinition;
  assertComfyWorkflow(workflow);
  return workflow;
}

export async function loadComfyWorkflow(path: string): Promise<ComfyWorkflowDefinition> {
  return parseComfyWorkflow(await readFile(path, "utf8"));
}

function assertDimension(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
}

export function generationSize(
  width: number,
  height: number,
  maxGenerationPixels = 1048576,
  alignment = 2,
): { width: number; height: number } {
  assertDimension(width, "width");
  assertDimension(height, "height");
  assertDimension(maxGenerationPixels, "maxGenerationPixels");
  assertDimension(alignment, "alignment");
  if (maxGenerationPixels < 4) {
    throw new Error("maxGenerationPixels must be at least 4");
  }
  const scale = Math.min(1, Math.sqrt(maxGenerationPixels / (width * height)));
  const aligned = (value: number) => Math.max(alignment, Math.floor(value / alignment) * alignment);
  return { width: aligned(width * scale), height: aligned(height * scale) };
}

function nodeInputs(prompt: Record<string, ComfyWorkflowNode>, id: string): Record<string, unknown> {
  const node = prompt[id];
  if (!node) throw new Error(`Missing ComfyUI workflow node: ${id}`);
  return node.inputs;
}

export function buildComfyPrompt(
  workflow: ComfyWorkflowDefinition,
  input: ComfyWorkflowInput,
): Record<string, unknown> {
  assertComfyWorkflow(workflow);
  if (typeof input.image !== "string" || input.image.trim() === "") {
    throw new Error("image is required");
  }
  if (typeof input.positive !== "string" || input.positive.trim() === "") {
    throw new Error("positive prompt is required");
  }
  const prompt = structuredClone(workflow.prompt);
  const { meta } = workflow;
  if (meta.family === 'qwen-image-2.1') {
    assertQwenNaturalPrompt(input.positive, 'Qwen positive prompt')
    if (typeof input.negative !== 'string') throw new Error('Qwen negative prompt is required')
    assertQwenNaturalPrompt(input.negative, 'Qwen negative prompt')
    const imageNode = nodeInputs(prompt, meta.bindings.image);
    const encoder = nodeInputs(prompt, meta.bindings.positive);
    const samplerNode = nodeInputs(prompt, meta.bindings.seed);
    imageNode.image = input.image;
    encoder[meta.bindings.positiveInput ?? 'prompt'] = input.positive;
    encoder[meta.bindings.negativeInput ?? 'negative_prompt'] = input.negative;
    const resolution = Number(encoder[meta.bindings.resolutionInput ?? 'resolution']);
    if (!Number.isInteger(resolution) || resolution < 256 || resolution > 2048) {
      throw new Error('Qwen resolution must be an integer between 256 and 2048');
    }
    if (input.seed !== undefined) {
      if (!Number.isInteger(input.seed) || input.seed < 0) throw new Error('seed must be a non-negative integer');
      samplerNode.seed = input.seed;
    }
    if (input.denoise !== undefined) {
      if (!Number.isFinite(input.denoise) || input.denoise < 0 || input.denoise > meta.denoise) {
        throw new Error(`denoise must be between 0 and ${meta.denoise}`);
      }
      samplerNode.denoise = input.denoise;
    }
    return prompt;
  }
  const widthNode = nodeInputs(prompt, meta.bindings.width);
  const heightNode = nodeInputs(prompt, meta.bindings.height);
  const size = generationSize(
    input.width ?? Number(widthNode.width),
    input.height ?? Number(heightNode.height),
    meta.maxGenerationPixels,
    meta.dimensionAlignment ?? 2,
  );
  nodeInputs(prompt, meta.bindings.image).image = input.image;
  if (input.mask !== undefined) {
    if (typeof input.mask !== "string" || input.mask.trim() === "") throw new Error("mask must be a non-empty image name");
    if (!meta.bindings.mask) throw new Error("This ComfyUI workflow has no mask binding");
    nodeInputs(prompt, meta.bindings.mask).image = input.mask;
  }
  nodeInputs(prompt, meta.bindings.positive).text = input.positive;
  const negativeNode = nodeInputs(prompt, meta.bindings.negative);
  if (input.negative !== undefined) negativeNode.text = input.negative;
  widthNode.width = size.width;
  heightNode.height = size.height;
  const samplerNode = nodeInputs(prompt, meta.bindings.seed);
  if (input.seed !== undefined) {
    if (!Number.isInteger(input.seed) || input.seed < 0) throw new Error("seed must be a non-negative integer");
    samplerNode.seed = input.seed;
  }
  if (input.denoise !== undefined) {
    if (!Number.isFinite(input.denoise) || input.denoise < 0 || input.denoise > meta.denoise) {
      throw new Error(`denoise must be between 0 and ${meta.denoise}`);
    }
    samplerNode.denoise = input.denoise;
  }
  return prompt;
}
