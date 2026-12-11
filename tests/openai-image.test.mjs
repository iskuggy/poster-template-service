import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { test } from "node:test";

const source = await readFile(new URL("../cloudflare-worker.js", import.meta.url), "utf8");
const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const OPENAI = "gpt-image-2.5-sunburst";
const NANO3 = "gemini-nano-banana-3";
const PRO = "gemini-3-pro-image-preview";
const FAST = "gemini-2.5-flash-image";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aT1EAAAAASUVORK5CYII=";
const previousStats = { counts: { [PRO]: 359, [FAST]: 205 }, total: 564, updatedAt: "2026-09-23T09:29:00Z" };

function fixture(upstream = async () => Response.json({ data: [{ b64_json: PNG }] })) {
  const calls = [];
  let stored = structuredClone(previousStats);
  let writes = 0;
  const env = {
    ACCESS_USERNAME: "test-team", ACCESS_PASSWORD: "test-password", OPENAI_API_KEY: "test-openai-key",
    GEMINI_API_KEY: "test-gemini-key", ALLOWED_ORIGIN: "https://iskuggy.github.io",
    JUXIA_STATS: {
      async get(key) { assert.equal(key, "generation-stats:v1"); return structuredClone(stored); },
      async put(key, value) { assert.equal(key, "generation-stats:v1"); stored = JSON.parse(value); writes++; }
    }
  };
  const context = vm.createContext({
    Response, Request, URL, Blob, FormData, Uint8Array, AbortController, atob, btoa, setTimeout, clearTimeout,
    fetch: async (url, options) => { calls.push({ url, options }); return upstream(url, options); }
  });
  vm.runInContext(source.replace("export default {", "globalThis.worker = {"), context);
  return { env, calls, worker: context.worker, stats: () => stored, writes: () => writes };
}

function request({ path = "/api/openai-image", model = OPENAI, size = "1080x1440", image = true, auth = true, base64 = PNG, file = false, aspectRatio } = {}) {
  const form = new FormData();
  form.append("model", model);
  form.append("prompt", "保留参考图产品结构，生成电影自然光无字海报底图。");
  form.append("size", size);
  if (aspectRatio) form.append("aspect_ratio", aspectRatio);
  if (image) {
    if (file) form.append("reference_image", new Blob([Buffer.from(PNG, "base64")], { type: "image/png" }), "reference.png");
    else {
      form.append("reference_image_base64", base64);
      form.append("reference_mime_type", "image/png");
    }
  }
  return new Request(`https://worker.example${path}`, {
    method: "POST", headers: auth ? { Authorization: `Basic ${btoa("test-team:test-password")}` } : {}, body: form
  });
}

test("OpenAI sends the reference image and counts one success without changing Nano Banana history", async () => {
  const f = fixture();
  const response = await f.worker.fetch(request(), f.env);
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.imageUrl, `data:image/png;base64,${PNG}`);
  assert.deepEqual(payload.stats.counts, { [OPENAI]: 1, [NANO3]: 0, [PRO]: 359, [FAST]: 205 });
  assert.equal(payload.stats.total, 565);
  assert.equal(f.writes(), 1);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), f.env.ALLOWED_ORIGIN);
  const { url, options } = f.calls[0];
  assert.equal(url, "https://api.openai.com/v1/images/edits");
  assert.equal(options.headers.Authorization, "Bearer test-openai-key");
  assert.equal(options.headers["Content-Type"], undefined);
  for (const [key, value] of Object.entries({ model: OPENAI, size: "1056x1408", quality: "high", output_format: "png", n: "1" })) {
    assert.equal(options.body.get(key), value);
  }
  assert.equal(options.body.get("image[]").type, "image/png");
  assert.deepEqual(Buffer.from(await options.body.get("image[]").arrayBuffer()), Buffer.from(PNG, "base64"));
  assert.ok(!JSON.stringify(payload).includes("test-openai-key"));
});

test("old KV data gains an OpenAI zero without resetting prior totals", async () => {
  const f = fixture();
  const response = await f.worker.fetch(new Request("https://worker.example/api/generation-stats", {
    headers: { Authorization: `Basic ${btoa("test-team:test-password")}` }
  }), f.env);
  const { stats } = await response.json();
  assert.deepEqual(stats.counts, { [OPENAI]: 0, [NANO3]: 0, [PRO]: 359, [FAST]: 205 });
  assert.equal(stats.total, 564);
  assert.equal(f.writes(), 0);
});

test("Nano Banana 3 generation increments its own count and keeps every other history", async () => {
  const f = fixture(async () => Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: PNG, mimeType: "image/png" } }] } }] }));
  const response = await f.worker.fetch(request({ path: "/api/gemini-image", model: NANO3 }), f.env);
  assert.equal(response.status, 200);
  const { stats } = await response.json();
  assert.deepEqual(stats.counts, { [OPENAI]: 0, [NANO3]: 1, [PRO]: 359, [FAST]: 205 });
  assert.equal(stats.total, 565);
  assert.equal(f.calls[0].url.includes(`/${encodeURIComponent(NANO3)}:generateContent`), true);
});

test("each selected size maps to valid OpenAI dimensions and exports retain their own dimensions", async () => {
  for (const [size, expected] of Object.entries({ "1080x1440": "1056x1408", "1242x1660": "1248x1664", "1080x1350": "1088x1360", "1080x1080": "1088x1088", "1440x1080": "1408x1056" })) {
    const f = fixture();
    assert.equal((await f.worker.fetch(request({ size }), f.env)).status, 200);
    assert.equal(f.calls[0].options.body.get("size"), expected);
    const [w, h] = expected.split("x").map(Number);
    assert.equal(w % 16, 0); assert.equal(h % 16, 0);
    assert.ok(w * h >= 655360 && w * h <= 8294400);
    assert.ok(html.includes(`"${size}": {`));
  }
});

test("multipart reference files work as well as browser base64", async () => {
  const f = fixture();
  assert.equal((await f.worker.fetch(request({ file: true }), f.env)).status, 200);
  assert.equal(f.calls[0].options.body.get("image[]").size, Buffer.from(PNG, "base64").length);
});

test("unauthorized, missing key, missing image and invalid input never reach OpenAI or increment counts", async () => {
  for (const [options, expected, missingKey] of [
    [{ auth: false }, 401], [{}, 503, true], [{ image: false }, 400],
    [{ model: PRO }, 400], [{ size: "1x1" }, 400], [{ base64: "%%%" }, 400]
  ]) {
    const f = fixture();
    if (missingKey) delete f.env.OPENAI_API_KEY;
    assert.equal((await f.worker.fetch(request(options), f.env)).status, expected);
    assert.equal(f.calls.length, 0); assert.equal(f.writes(), 0);
    assert.deepEqual(f.stats(), previousStats);
  }
});

test("upstream errors and empty output do not count or trigger automatic paid retries", async () => {
  for (const [status, body, expected] of [
    [429, { error: { message: "Rate limited", code: "rate_limit" } }, 429],
    [403, { error: { message: "Model access denied" } }, 403],
    [200, { data: [] }, 502], [200, { data: [{ b64_json: "" }] }, 502]
  ]) {
    const f = fixture(async () => Response.json(body, { status }));
    assert.equal((await f.worker.fetch(request(), f.env)).status, expected);
    assert.equal(f.calls.length, 1); assert.equal(f.writes(), 0);
  }
  const f = fixture(async () => { throw new TypeError("network failed"); });
  assert.equal((await f.worker.fetch(request(), f.env)).status, 502);
  assert.equal(f.calls.length, 1); assert.equal(f.writes(), 0);
});

test("existing Gemini generation still increments only its own model", async () => {
  const f = fixture(async () => Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: PNG, mimeType: "image/png" } }] } }] }));
  const response = await f.worker.fetch(request({ path: "/api/gemini-image", model: FAST }), f.env);
  assert.equal(response.status, 200);
  const { stats } = await response.json();
  assert.deepEqual(stats.counts, { [OPENAI]: 0, [NANO3]: 0, [PRO]: 359, [FAST]: 206 });
  assert.equal(stats.total, 565);
});

test("OpenAI and Gemini share the existing instance queue and cumulative counts", async () => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  let arrived;
  const started = new Promise(resolve => { arrived = resolve; });
  const f = fixture(async url => {
    if (url.includes("openai.com")) { arrived(); await waiting; return Response.json({ data: [{ b64_json: PNG }] }); }
    return Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: PNG } }] } }] });
  });
  const first = f.worker.fetch(request(), f.env);
  await started;
  const second = f.worker.fetch(request({ path: "/api/gemini-image", model: PRO }), f.env);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.length, 1);
  release();
  assert.equal((await first).status, 200); assert.equal((await second).status, 200);
  assert.equal(f.stats().total, 566);
  assert.deepEqual(f.stats().counts, { [OPENAI]: 1, [NANO3]: 0, [PRO]: 360, [FAST]: 205 });
});

function browserFixture(fetch) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      id, value: "", textContent: "", options: [], style: { setProperty() {} }, dataset: {},
      classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
      setAttribute() {},
      getBoundingClientRect() { return { width: 520, height: 693, left: 0, top: 0, right: 520, bottom: 693 }; },
      querySelector(selector) { return selector === "strong" ? { textContent: "" } : null; },
      querySelectorAll() { return []; },
      listeners: {},
      addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); },
      appendChild(option) { this.options.push(option); }
    });
    return elements.get(id);
  }
  const store = {};
  const clipboard = { text: "", async writeText(text) { this.text = text; } };
  const context = vm.createContext({
    document: { getElementById: element, querySelector: () => null,
      querySelectorAll: selector => selector === "input, textarea, select"
        ? ["promptOutput", "brand", "headline", "subtitle", "sellingPoint", "manualTextAdjust", "modalModel"].map(element)
        : [],
      addEventListener() {}, createElement: () => ({ value: "", textContent: "", style: { setProperty() {} }, className: "", classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } }, dataset: {}, querySelectorAll: () => [] }) },
    getComputedStyle: () => ({ paddingLeft: "0px", paddingRight: "0px" }),
    window: { location: { protocol: "https:", hostname: "iskuggy.github.io" }, addEventListener() {} },
    localStorage: {
      setItem(key, value) { store[key] = value; },
      getItem(key) { return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null; }
    },
    navigator: { clipboard },
    Image: class Image {
      set src(value) {
        this._src = value;
        this.width = this.naturalWidth = 1;
        this.height = this.naturalHeight = 1;
        queueMicrotask(() => this.onload?.());
      }
      get src() { return this._src; }
    },
    URL: new Proxy(URL, {
      get(target, prop, receiver) {
        if (prop === "createObjectURL") return () => "blob:test";
        if (prop === "revokeObjectURL") return () => {};
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }),
    FormData, AbortController, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, btoa, fetch
  });
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  // Load actual app declarations and event wiring without auto-login or DOM rendering.
  const startup = script.lastIndexOf("    configureServiceOptionsForDeployment();");
  vm.runInContext(script.slice(0, startup) + `
    globalThis.app = { state, fields, serviceModels, applyGenerationStats, getGenerationTotal, getModelPromptStrategy, callLocalProxy, buildPrompt, generateImage, closeSettings, saveSettings, updateOutputPreview, detectReferenceMimeType, prepareReferenceImage, removeOuterDarkMatte, renderResult };
    fileToBase64 = async () => "${PNG}";
  `, context);
  return { app: context.app, elements, store, clipboard };
}

function armHandEditedPrompt(elements) {
  const designMode = elements.get("designMode");
  designMode.value = "cinematic";
  designMode.options = [{ textContent: "电影自然光" }];
  designMode.selectedIndex = 0;
  const prompt = elements.get("promptOutput");
  const edited = "只保留这一句手改提示：湖面侧逆光，不要模板长文。";
  prompt.value = edited;
  for (const handler of prompt.listeners.input) handler();
  return { prompt, edited };
}

function allowGeneration(app, env) {
  app.state.apiConfig.accessUsername = env.ACCESS_USERNAME;
  app.state.apiConfig.accessPassword = env.ACCESS_PASSWORD;
  app.state.referenceFile = { type: "image/png" };
  app.fields.modalModel.value = NANO3;
}

test("switching the model dropdown persists the choice so a reload restores it", () => {
  const f = fixture();
  const { app, elements, store } = browserFixture(async (url, options) => f.worker.fetch(new Request(url, options), f.env));
  const modelSelect = elements.get("modalModel");
  modelSelect.options = [{ value: NANO3, textContent: "Nano Banana 3（最新）" }];
  modelSelect.selectedIndex = 0;
  modelSelect.value = NANO3;
  for (const handler of modelSelect.listeners.change || []) handler();
  const saved = JSON.parse(store.juxiaDesignLabSettings);
  assert.equal(saved.apiConfig.model, NANO3);
  assert.equal(app.state.apiConfig.model, NANO3);
});

test("browser offers OpenAI first, routes to its Worker endpoint and displays migrated success counts", async () => {
  const f = fixture();
  const { app, elements } = browserFixture(async (url, options) => f.worker.fetch(new Request(url, options), f.env));
  app.state.apiConfig.accessUsername = f.env.ACCESS_USERNAME;
  app.state.apiConfig.accessPassword = f.env.ACCESS_PASSWORD;
  app.state.referenceFile = { type: "image/png" };
  assert.equal(app.serviceModels["local-proxy"][0][0], NANO3);
  assert.equal(app.serviceModels["local-proxy"].at(-1)[0], OPENAI);
  assert.equal(app.serviceModels["gemini-direct"][0][0], NANO3);
  assert.equal(app.serviceModels["gemini-direct"].some(([model]) => model === OPENAI), false);
  assert.ok(app.getModelPromptStrategy(OPENAI).join().includes("OpenAI"));
  assert.ok(!app.getModelPromptStrategy(OPENAI).join().includes("Nano Banana"));
  assert.ok(app.getModelPromptStrategy(NANO3).join().includes("Nano Banana 3"));
  assert.equal(html.indexOf('data-model-count="gemini-nano-banana-3"') < html.indexOf('data-model-count="gemini-3-pro-image-preview"'), true);
  assert.equal(html.indexOf('data-model-count="gemini-2.5-flash-image"') < html.indexOf('data-model-count="gpt-image-2.5-sunburst"'), true);
  app.applyGenerationStats(previousStats);
  assert.equal(elements.get("generationCountOpenAI").textContent, "0");
  assert.equal(app.getGenerationTotal(), 564);
  const image = await app.callLocalProxy({ ...app.state.apiConfig, model: OPENAI, prompt: "真实产品商业摄影无字底图" });
  assert.equal(image, `data:image/png;base64,${PNG}`);
  app.applyGenerationStats(app.state.pendingGenerationStats);
  assert.equal(elements.get("generationCountOpenAI").textContent, "1");
  assert.equal(elements.get("generationCountNano3").textContent, "0");
  assert.equal(elements.get("generationCountPro").textContent, "359");
  assert.equal(elements.get("generationCountFast").textContent, "205");
  assert.equal(elements.get("generationTotalCount").textContent, "565");
});

test("Gemini image requests pass a supported aspect ratio and omit any other", async () => {
  for (const aspectRatio of ["3:4", "4:5", "1:1", "4:3"]) {
    const f = fixture(async () => Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: PNG, mimeType: "image/png" } }] } }] }));
    assert.equal((await f.worker.fetch(request({ path: "/api/gemini-image", model: NANO3, aspectRatio }), f.env)).status, 200);
    const body = JSON.parse(f.calls[0].options.body);
    assert.deepEqual(body.generationConfig.responseModalities, ["TEXT", "IMAGE"]);
    assert.equal(body.generationConfig.imageConfig.aspectRatio, aspectRatio);
    assert.ok(f.calls[0].options.signal);
  }

  const skipped = fixture(async () => Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: PNG } }] } }] }));
  assert.equal((await skipped.worker.fetch(request({ path: "/api/gemini-image", model: NANO3, aspectRatio: "21:9" }), skipped.env)).status, 200);
  assert.equal(JSON.parse(skipped.calls[0].options.body).generationConfig.imageConfig, undefined);
});

test("Gemini aborts a hung image request instead of holding the queue", async () => {
  const f = fixture((url, options) => new Promise((resolve, reject) => {
    if (!options.signal) {
      reject(new Error("missing abort signal"));
      return;
    }
    options.signal.addEventListener("abort", () => {
      const error = new Error("The operation was aborted");
      error.name = "AbortError";
      reject(error);
    });
  }));
  f.env.GEMINI_TIMEOUT_MS = 30;
  const response = await f.worker.fetch(request({ path: "/api/gemini-image", model: NANO3, aspectRatio: "3:4" }), f.env);
  assert.equal(response.status, 502);
  const payload = await response.json();
  assert.equal(payload.error.code, "GEMINI_TIMEOUT");
  assert.match(payload.error.message, /超时/);
  assert.equal(f.calls.length, 1);
  assert.equal(f.writes(), 0);
});

test("scene brief is included in the generation prompt and omitted when blank", () => {
  const f = fixture();
  const { app } = browserFixture(async (url, options) => f.worker.fetch(new Request(url, options), f.env));
  app.fields.sceneBrief.value = "湖边黄昏，钓箱放在船头";
  assert.match(app.buildPrompt(), /用户画面表达（必须落实，优先于笼统场景描述）：湖边黄昏，钓箱放在船头/);
  app.fields.sceneBrief.value = "   ";
  const blank = app.buildPrompt();
  assert.equal(blank.includes("湖边黄昏"), false);
  assert.equal(blank.includes("必须落实"), false);
});

test("a hand-edited advanced prompt survives typing and generating", async () => {
  const f = fixture(async () => Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: PNG, mimeType: "image/png" } }] } }] }));
  const sent = [];
  const { app, elements } = browserFixture(async (url, options) => {
    sent.push(options.body.get("prompt"));
    return f.worker.fetch(new Request(url, options), f.env);
  });
  allowGeneration(app, f.env);
  const { prompt, edited } = armHandEditedPrompt(elements);
  assert.equal(prompt.value, edited);
  assert.equal(app.state.promptManuallyEdited, true);
  await app.generateImage();
  assert.equal(sent.at(-1), edited);
  assert.equal(prompt.value, edited);
});

test("copying, replacing the photo, editing poster copy, and retry keep a hand-edited prompt", async () => {
  const f = fixture(async () => Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: PNG, mimeType: "image/png" } }] } }] }));
  const sent = [];
  const { app, elements, clipboard } = browserFixture(async (url, options) => {
    sent.push(options.body.get("prompt"));
    return f.worker.fetch(new Request(url, options), f.env);
  });
  allowGeneration(app, f.env);

  const copied = armHandEditedPrompt(elements);
  for (const handler of elements.get("copyPrompt").listeners.click) await handler();
  assert.equal(copied.prompt.value, copied.edited);
  assert.equal(clipboard.text, copied.edited);

  const replaced = armHandEditedPrompt(elements);
  const reference = elements.get("referenceImage");
  reference.files = [{ name: "box.png", type: "image/png" }];
  for (const handler of reference.listeners.change) handler({ target: reference });
  assert.equal(replaced.prompt.value, replaced.edited);

  for (const id of ["brand", "headline", "subtitle", "sellingPoint"]) {
    const armed = armHandEditedPrompt(elements);
    const field = elements.get(id);
    field.value = "改过的文案";
    for (const handler of field.listeners.input) handler();
    assert.equal(armed.prompt.value, armed.edited, id);
  }

  const retried = armHandEditedPrompt(elements);
  await app.generateImage();
  assert.equal(sent.at(-1), retried.edited);
  await app.generateImage(app.state.lastRun);
  assert.equal(retried.prompt.value, retried.edited);
  assert.equal(app.state.promptManuallyEdited, true);
  await app.generateImage();
  assert.equal(sent.at(-1), retried.edited);
});

test("toggling manual text adjust and switching model keep a hand-edited prompt while auto prompt updates on model switch", () => {
  const f = fixture();
  const { app, elements } = browserFixture(async (url, options) => f.worker.fetch(new Request(url, options), f.env));
  const designMode = elements.get("designMode");
  designMode.value = "cinematic";
  designMode.options = [{ textContent: "电影自然光" }];
  designMode.selectedIndex = 0;

  const modelSelect = elements.get("modalModel");
  modelSelect.options = [
    { value: NANO3, textContent: "Nano Banana 3（最新）" },
    { value: OPENAI, textContent: "GPT Image 2.5" }
  ];
  modelSelect.selectedIndex = 0;
  modelSelect.value = NANO3;

  const manualToggle = elements.get("manualTextAdjust");
  manualToggle.checked = false;

  const { prompt, edited } = armHandEditedPrompt(elements);
  for (const handler of manualToggle.listeners.change || []) handler({ target: manualToggle });
  assert.equal(prompt.value, edited);
  assert.equal(app.state.promptManuallyEdited, true);

  modelSelect.selectedIndex = 1;
  modelSelect.value = OPENAI;
  for (const handler of modelSelect.listeners.change || []) handler();
  assert.equal(prompt.value, edited);
  assert.equal(app.state.promptManuallyEdited, true);

  app.state.promptManuallyEdited = false;
  modelSelect.selectedIndex = 0;
  modelSelect.value = NANO3;
  for (const handler of modelSelect.listeners.change || []) handler();
  assert.equal(app.state.promptManuallyEdited, false);
  assert.match(prompt.value, /Nano Banana 3/);
});

test("cancelling size change restores modalSize and saving a new size keeps an existing poster preview matched to export", async () => {
  const f = fixture();
  const { app, elements } = browserFixture(async (url, options) => f.worker.fetch(new Request(url, options), f.env));
  const designMode = elements.get("designMode");
  designMode.value = "cinematic";
  designMode.options = [{ textContent: "电影自然光" }];
  designMode.selectedIndex = 0;

  const modalSize = elements.get("modalSize");
  const resultFrame = elements.get("resultFrame");
  const canvasSize = elements.get("canvasSize");
  const sizeHint = elements.get("sizeHint");

  app.state.apiConfig.size = "1080x1440";
  modalSize.value = "1080x1440";
  app.updateOutputPreview();
  assert.equal(resultFrame.style.aspectRatio, "3 / 4");
  assert.equal(canvasSize.textContent, "1080 × 1440");

  modalSize.value = "1080x1080";
  for (const handler of modalSize.listeners.change || []) handler();
  assert.equal(resultFrame.style.aspectRatio, "3 / 4");
  assert.equal(canvasSize.textContent, "1080 × 1440");
  assert.match(sizeHint.textContent, /商品主图/);

  app.closeSettings();
  assert.equal(modalSize.value, "1080x1440");
  assert.match(sizeHint.textContent, /小红书图文封面/);

  await app.renderResult(`data:image/png;base64,${PNG}`, { ...app.state.apiConfig, size: "1080x1440" });
  app.state.lastRun = { ...app.state.apiConfig, size: "1080x1440" };
  modalSize.value = "1080x1080";
  app.saveSettings();
  assert.equal(app.state.apiConfig.size, "1080x1080");
  assert.equal(resultFrame.style.aspectRatio, "3 / 4");
  assert.equal(canvasSize.textContent, "1080 × 1440");
});

test("unsupported image formats like HEIC are rejected instead of being mislabeled as PNG", async () => {
  const f = fixture();
  const { app, elements } = browserFixture(async (url, options) => f.worker.fetch(new Request(url, options), f.env));

  assert.equal(app.detectReferenceMimeType({ name: "photo.heic", type: "" }), "");
  assert.equal(app.detectReferenceMimeType({ name: "photo.heic", type: "image/heic" }), "");
  assert.equal(app.detectReferenceMimeType({ name: "photo.jpg", type: "" }), "image/jpeg");
  assert.equal(app.detectReferenceMimeType({ name: "photo.webp", type: "image/webp" }), "image/webp");

  await assert.rejects(app.prepareReferenceImage({ name: "photo.heic", type: "" }), /PNG、JPG、WebP/);
  await assert.rejects(app.prepareReferenceImage({ name: "photo.heic", type: "image/heic" }), /PNG、JPG、WebP/);

  const reference = elements.get("referenceImage");
  reference.files = [{ name: "photo.heic", type: "" }];
  for (const handler of reference.listeners.change || []) handler({ target: reference });
  assert.equal(app.state.referenceFile, null);
  assert.match(elements.get("statusMessage").textContent, /PNG、JPG、WebP/);
});

test("removeOuterDarkMatte ignores 2-corner dark photos and trims true 4-corner dark frames", async () => {
  const width = 100;
  const height = 100;
  let activePixels = null;

  function makePixels(painter) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const [r, g, b, a = 255] = painter(x, y);
        const idx = (y * width + x) * 4;
        data[idx] = r;
        data[idx + 1] = g;
        data[idx + 2] = b;
        data[idx + 3] = a;
      }
    }
    return data;
  }

  const context = vm.createContext({
    document: {
      getElementById: id => ({ id, value: "", textContent: "", options: [], style: { setProperty() {} }, dataset: {}, classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {}, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, appendChild() {} }),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      createElement(tag) {
        if (tag !== "canvas") return { value: "", textContent: "", style: {} };
        const canvas = {
          width: 0,
          height: 0,
          data: null,
          getContext() {
            return {
              drawImage(src) {
                canvas.data = src.pixels ? new Uint8ClampedArray(src.pixels) : new Uint8ClampedArray(src.data);
              },
              getImageData() {
                return { data: canvas.data };
              }
            };
          },
          toDataURL() {
            return `data:image/png;base64,CROPPED_${canvas.width}x${canvas.height}`;
          }
        };
        return canvas;
      }
    },
    getComputedStyle: () => ({ paddingLeft: "0px", paddingRight: "0px" }),
    window: { location: { protocol: "https:", hostname: "iskuggy.github.io" }, addEventListener() {} },
    localStorage: { setItem() {}, getItem: () => null },
    Image: class Image {
      set src(value) {
        this._src = value;
        this.width = this.naturalWidth = width;
        this.height = this.naturalHeight = height;
        this.pixels = activePixels;
        queueMicrotask(() => this.onload?.());
      }
      get src() { return this._src; }
    },
    FormData, AbortController, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, btoa, fetch: async () => ({})
  });
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const startup = script.lastIndexOf("    configureServiceOptionsForDeployment();");
  vm.runInContext(script.slice(0, startup) + "globalThis.removeOuterDarkMatte = removeOuterDarkMatte;", context);

  // Night sky photo: top 2 corners dark, bottom 2 corners bright ground. Should not crop.
  activePixels = makePixels((x, y) => (y < 40 ? [5, 5, 5] : [200, 180, 160]));
  const nightSky = "data:image/png;base64,NIGHT_SKY";
  assert.equal(await context.removeOuterDarkMatte(nightSky), nightSky);

  // True 4-corner dark frame (10px border around bright center). Should crop.
  activePixels = makePixels((x, y) => (x < 10 || x >= 90 || y < 10 || y >= 90 ? [4, 4, 4] : [220, 210, 200]));
  const framed = "data:image/png;base64,FRAMED";
  assert.equal(await context.removeOuterDarkMatte(framed), "data:image/png;base64,CROPPED_80x80");
});
