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
