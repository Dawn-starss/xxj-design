import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { buildComfyPrompt, generationSize, loadComfyWorkflow, type ComfyWorkflowDefinition } from "../src/providers/comfyWorkflow.js";

const workflowPath = fileURLToPath(new URL("../workflows/comfyui/product-fidelity-v1.json", import.meta.url));
const load = () => loadComfyWorkflow(workflowPath);

test("loads the required metadata and standard node graph", async () => {
  const workflow = await load();
  assert.equal(workflow.meta.id, "product-fidelity-v1");
  assert.equal(workflow.meta.checkpoint, "realisticVisionV60B1_v51VAE.safetensors");
  assert.equal(workflow.meta.sampler, "dpmpp_2m");
  assert.equal(workflow.meta.scheduler, "karras");
  assert.ok(workflow.meta.denoise <= 0.35);
  assert.ok(workflow.meta.steps <= 20);
  assert.equal(workflow.prompt[workflow.meta.bindings.image]?.class_type, "LoadImage");
  assert.equal(workflow.prompt[workflow.meta.bindings.width]?.class_type, "ImageScale");
  assert.equal(workflow.prompt[workflow.meta.bindings.width]?.inputs.crop, "disabled");
  assert.equal(workflow.prompt[workflow.meta.outputNodeId]?.class_type, "SaveImage");
  assert.ok(Object.values(workflow.prompt).some(node => node.class_type === "VAEEncode"));
  assert.ok(Object.values(workflow.prompt).some(node => node.class_type === "VAEDecode"));
});

test("contains no text-rendering nodes and negative prompt excludes text", async () => {
  const workflow = await load();
  const forbidden = new Set(["Text", "DrawText", "TextImage", "PreviewText"]);
  for (const node of Object.values(workflow.prompt)) assert.equal(forbidden.has(node.class_type), false, node.class_type);
  const negative = String(workflow.prompt[workflow.meta.bindings.negative]?.inputs.text).toLowerCase();
  for (const word of ["text", "watermark", "logo", "deformed"]) assert.ok(negative.includes(word));
});

test("binds runtime image, prompts, seed and denoise without mutating definition", async () => {
  const workflow = await load();
  const before = JSON.stringify(workflow);
  const prompt = buildComfyPrompt(workflow, {image:"input.png",positive:"clean scene",negative:"blur",seed:123,denoise:0.2}) as ComfyWorkflowDefinition["prompt"];
  assert.equal(prompt[workflow.meta.bindings.image]?.inputs.image, "input.png");
  assert.equal(prompt[workflow.meta.bindings.positive]?.inputs.text, "clean scene");
  assert.equal(prompt[workflow.meta.bindings.negative]?.inputs.text, "blur");
  assert.equal(prompt[workflow.meta.bindings.seed]?.inputs.seed, 123);
  assert.equal(prompt[workflow.meta.bindings.denoise]?.inputs.denoise, 0.2);
  assert.equal(JSON.stringify(workflow), before);
});

test("loads and binds the versioned Qwen-Image-2.1 direct workflow", async () => {
  const workflow = await loadComfyWorkflow(fileURLToPath(new URL("../workflows/comfyui/qwen-image-2.1-direct-v1.json", import.meta.url)));
  assert.equal(workflow.meta.family, "qwen-image-2.1");
  assert.equal(workflow.meta.bindings.positiveInput, "prompt");
  assert.equal(workflow.meta.bindings.negativeInput, "negative_prompt");
  assert.equal(workflow.meta.outputNodeId, "10");
  assert.equal(Object.values(workflow.prompt).some((node) => node.class_type === "RemoveBackground"), false);
  const before = JSON.stringify(workflow);
  const prompt = buildComfyPrompt(workflow, {
    image: "verified-source.png",
    positive: "以原图为唯一商品参考，保持商品细节不变，在柔和自然光下构图。",
    negative: "不要改变商品，不要添加文字、水印或额外商品。",
    seed: 42,
  }) as ComfyWorkflowDefinition["prompt"];
  assert.equal(prompt["4"]?.inputs.image, "verified-source.png");
  assert.equal(prompt["24"]?.inputs.prompt, "以原图为唯一商品参考，保持商品细节不变，在柔和自然光下构图。");
  assert.equal(prompt["24"]?.inputs.negative_prompt, "不要改变商品，不要添加文字、水印或额外商品。");
  assert.equal(prompt["8"]?.inputs.seed, 42);
  assert.equal(JSON.stringify(workflow), before);
});

 test("Qwen direct workflow rejects broken source/output bindings", async () => {
  const workflow = await loadComfyWorkflow(fileURLToPath(new URL("../workflows/comfyui/qwen-image-2.1-direct-v1.json", import.meta.url)));
  const broken = structuredClone(workflow);
  broken.prompt["24"]!.inputs["images.image_1"] = ["31:16", 0];
  assert.throws(() => buildComfyPrompt(broken, { image: "source.png", positive: "中文提示词" }), /Qwen text encoder/);
});

test("Qwen direct workflow preserves spaced punctuation verbatim and rejects invalid prompts", async () => {
  const workflow = await loadComfyWorkflow(fileURLToPath(new URL("../workflows/comfyui/qwen-image-2.1-direct-v1.json", import.meta.url)));
  const positive = "  以原图为唯一参考，保留商品  细节不变，在 柔和 自然光 下构图。 ";
  const negative = "  不要改变商品；不要添加文字、水印  或额外商品！ ";
  const prompt = buildComfyPrompt(workflow, { image: "source.png", positive, negative }) as ComfyWorkflowDefinition["prompt"];
  assert.equal(prompt["24"]?.inputs.prompt, positive);
  assert.equal(prompt["24"]?.inputs.negative_prompt, negative);
  assert.throws(() => buildComfyPrompt(workflow, { image: "source.png", positive: "clean studio, soft light", negative: "no text, watermark" }), /Qwen positive prompt.*Chinese natural language/);
  assert.throws(() => buildComfyPrompt(workflow, { image: "source.png", positive: "", negative: "不要改变商品。" }), /positive prompt is required/);
  assert.throws(() => buildComfyPrompt(workflow, { image: "source.png", positive: "保持商品不变。", negative: "" }), /Qwen negative prompt.*non-empty/);
  assert.throws(() => buildComfyPrompt(workflow, { image: "source.png", positive: "保持商品不变。", negative: "文字，水印，模糊" }), /Qwen negative prompt.*keyword list/);
  assert.throws(() => buildComfyPrompt(workflow, { image: "source.png", positive: "保持商品不变。" }), /Qwen negative prompt is required/);
});

test("builds deterministic prompts", async () => {
  const workflow = await load();
  const input = {image:"input.png",positive:"scene",seed:7,width:800,height:600};
  assert.deepEqual(buildComfyPrompt(workflow, input), buildComfyPrompt(workflow, input));
});

test("limits generation pixels and preserves aspect ratio with even dimensions", () => {
  const size = generationSize(4000, 3000);
  assert.ok(size.width * size.height <= 1048576);
  assert.ok(Math.abs(size.width / size.height - 4 / 3) < 0.02);
  assert.equal(size.width % 2, 0);
  assert.equal(size.height % 2, 0);
  assert.deepEqual(generationSize(800, 600), {width:800,height:600});
});

test("supports scene-only 8-pixel dimension alignment without changing the fidelity default", () => {
  assert.deepEqual(generationSize(886, 1182, 1048576, 8), { width: 880, height: 1176 });
  assert.deepEqual(generationSize(886, 1182), { width: 886, height: 1182 });
});

test("rejects invalid dimensions and excessive denoise", async () => {
  assert.throws(() => generationSize(0, 100), /positive integer/);
  assert.throws(() => generationSize(100, 100, 2), /at least 4/);
  const workflow = await load();
  assert.throws(() => buildComfyPrompt(workflow, {image:"x",positive:"y",denoise:0.36}), /denoise/);
  assert.throws(() => buildComfyPrompt(workflow, {image:"",positive:"y"}), /image/);
});

test("Qwen direct workflow rejects RMBG and alpha cutout node classes", async () => {
  const workflow = await loadComfyWorkflow(fileURLToPath(new URL("../workflows/comfyui/qwen-image-2.1-direct-v1.json", import.meta.url)));
  for (const classType of ["RMBG", "RemoveBackground", "JoinImageWithAlpha", "ImageRemoveBackground"]) {
    const mutated = structuredClone(workflow);
    mutated.prompt["99"] = { class_type: classType, inputs: {} };
    assert.throws(
      () => buildComfyPrompt(mutated, { image: "source.png", positive: "以原图为唯一参考，保留商品细节。", negative: "不要改变商品，不要添加水印。" }),
      /RMBG|background-removal|cutout/,
      classType,
    );
  }
});
