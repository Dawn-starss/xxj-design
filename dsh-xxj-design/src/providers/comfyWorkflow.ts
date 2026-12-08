import { readFile } from "node:fs/promises";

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
    };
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
  const sceneWorkflow = meta.id === "product-scene-variants-v1" || meta.id === "product-scene-variants-v2";
  if ((meta.id !== "product-fidelity-v1" && !sceneWorkflow) || meta.version < 1) {
    throw new Error("Invalid product workflow metadata");
  }
  if (meta.dimensionAlignment !== undefined && meta.dimensionAlignment !== 2 && meta.dimensionAlignment !== 8) {
    throw new Error("Product workflow dimensionAlignment must be 2 or 8");
  }
  const maxDenoise = sceneWorkflow ? 0.90 : 0.35;
  if (!Number.isFinite(meta.denoise) || meta.denoise < 0 || meta.denoise > maxDenoise) {
    throw new Error("Product workflow denoise must be between 0 and " + maxDenoise);
  }
  if (!Number.isInteger(meta.steps) || meta.steps < 1 || meta.steps > 20) {
    throw new Error("Product fidelity steps must be between 1 and 20");
  }
  if (!Number.isInteger(meta.maxGenerationPixels) || meta.maxGenerationPixels < 4) {
    throw new Error("maxGenerationPixels must be an integer of at least 4");
  }
  const requiredNodes = new Set<string>([
    ...Object.values(meta.bindings).filter((id): id is string => typeof id === "string"), meta.outputNodeId,
  ]);
  for (const id of requiredNodes) {
    const node = workflow.prompt[id];
    if (!node || typeof node.class_type !== "string" || !node.inputs || typeof node.inputs !== "object") {
      throw new Error(`Invalid ComfyUI workflow node: ${id}`);
    }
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

function sameConnection(value: unknown, nodeId: string): boolean {
  return Array.isArray(value) && value.length === 2 && value[0] === nodeId && value[1] === 0;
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
