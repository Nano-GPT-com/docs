#!/usr/bin/env node

import fs from 'node:fs/promises';
import { fetchJson } from './fetch-json.mjs';

const MODELS_URL = 'https://api.nano-gpt.com/api/v1/models?detailed=true';
const DOCS_CONFIG_PATH = 'docs.json';
const OPENAPI_PATH = 'api-reference/openapi.json';
const MODEL_VARIABLE = 'example-text-model';
const LEGACY_EXAMPLE_MODEL = 'openai/gpt-5.2';
const EXPECTED_PLACEHOLDER = `{{${MODEL_VARIABLE}}}`;
// Counts go stale here: this repo can't read the site's generated count, so name no total.
const HAND_WRITTEN_MODEL_COUNT = /(hundreds|thousands)( of| more)? ([a-z][a-z,-]* ){0,4}models|[0-9],?[0-9]{2,3}\+? ([a-z][a-z-]* ){0,3}models/i;
const SHARED_IMPORT = "import { exampleTextModel, exampleTextModelName } from '/snippets/example-text-model.mdx';";

async function listMdxFiles(directory = '.') {
  const files = [];

  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;

    const entryPath = directory === '.' ? entry.name : `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...await listMdxFiles(entryPath));
    } else if (entry.isFile() && entry.name.endsWith('.mdx')) {
      files.push(entryPath);
    }
  }

  return files;
}

function availableModels(payload) {
  return new Map((payload?.data || [])
    .filter(entry => typeof entry?.id === 'string' && entry.id.trim() && entry.available !== false)
    .map(entry => [entry.id, entry]));
}

async function main() {
  const config = JSON.parse(await fs.readFile(DOCS_CONFIG_PATH, 'utf8'));
  const exampleModel = config?.variables?.[MODEL_VARIABLE];

  if (typeof exampleModel !== 'string' || exampleModel.length === 0) {
    throw new Error(`Missing docs.json variable: ${MODEL_VARIABLE}`);
  }

  const payload = await fetchJson(MODELS_URL);
  const liveModels = availableModels(payload);
  if (!liveModels.has(exampleModel)) {
    throw new Error(`docs.json ${MODEL_VARIABLE} is not in GET /api/v1/models: ${exampleModel}`);
  }

  const openApiText = await fs.readFile(OPENAPI_PATH, 'utf8');
  const openApi = JSON.parse(openApiText);
  const textPaths = ['/v1/chat/completions', '/v1/completions', '/talk-to-gpt', '/v1/messages', '/v1/responses'];
  const exampleHosts = textPaths.map((path) => {
    const pathItem = openApi.paths?.[path];
    if (!pathItem?.post) throw new Error(`Missing OpenAPI POST ${path}`);
    const servers = pathItem?.post?.servers || pathItem?.servers || openApi.servers;
    const url = servers?.[0]?.url;
    if (!URL.canParse(url) || new URL(url).pathname !== '/api') {
      throw new Error(`OpenAPI POST ${path} requires a server URL with path /api`);
    }
    return [`OpenAPI text host for ${path}`, new URL(url).origin];
  });
  if (config.api?.baseUrl) exampleHosts.push(['Mintlify API host', new URL(config.api.baseUrl).origin]);
  const primaryOrigin = new URL(MODELS_URL).origin;
  const catalogs = new Map([[primaryOrigin, liveModels]]);
  async function catalogFor(origin) {
    if (!catalogs.has(origin)) {
      if (origin !== 'https://nano-gpt.com') throw new Error(`Unexpected model catalog host: ${origin}`);
      catalogs.set(origin, availableModels(await fetchJson(`${origin}/api/v1/models`)));
    }
    return catalogs.get(origin);
  }
  for (const [label, exampleHost] of exampleHosts) {
    if (!(await catalogFor(exampleHost)).has(exampleModel)) {
      throw new Error(`Canonical example model ${exampleModel} is unavailable on the ${label} ${exampleHost}`);
    }
  }
  const images = openApi.paths['/v1/images/generations'];
  if (images) {
    const servers = images.post?.servers || images.servers || openApi.servers;
    if (servers?.[0]?.url !== 'https://api.nano-gpt.com') {
      throw new Error('/v1/images/generations must default to https://api.nano-gpt.com');
    }
  }
  if (!openApiText.includes(exampleModel)) {
    throw new Error(`${OPENAPI_PATH} does not contain the canonical example model: ${exampleModel}`);
  }

  // Text recommendations must not lower upload/runtime limits for media operations.
  const mediaPathPattern = /^\/(?:check-midjourney-status$|nsfw\/image$|generate-video(?:\/|$)|(?:v1\/)?video\/|v1\/(?:images\/edits|moderations|embeddings)$|transcribe(?:\/|$)|tts$|voice-clone\/)/;
  for (const [path, pathItem] of Object.entries(openApi.paths || {})) {
    if (!mediaPathPattern.test(path)) continue;
    for (const method of ['get', 'post', 'put', 'patch', 'delete', 'head', 'options']) {
      const operation = pathItem[method];
      if (!operation) continue;
      const servers = operation.servers || pathItem.servers || openApi.servers;
      if (servers?.[0]?.url !== 'https://api.nano-gpt.com/api') {
        throw new Error(`${method.toUpperCase()} ${path} must default to the direct media API host`);
      }
    }
  }

  const staleFiles = [];
  const hardCodedCanonicalFiles = [];
  const unresolved = [];
  for (const filePath of await listMdxFiles()) {
    const content = await fs.readFile(filePath, 'utf8');
    const frontmatter = content.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/)?.[1];
    if (frontmatter) {
      for (const binding of frontmatter.matchAll(/^[ \t]*openapi:\s*(['"]?)([a-z]+)\s+(\/[^\s'"]+)\1\s*(?:#.*)?$/gim)) {
        const [, , method, path] = binding;
        if (!openApi.paths[path]?.[method.toLowerCase()]) unresolved.push(`${filePath}: ${method} ${path}`);
      }
    }
    if (HAND_WRITTEN_MODEL_COUNT.test(content)) {
      throw new Error(`${filePath} writes a total model count by hand`);
    }
    const codeBlocks = [...content.matchAll(/```[^\n]*\n([\s\S]*?)```/g)];
    if (codeBlocks.some((match) => match[1].includes('ExampleModelHostNotice'))) {
      throw new Error(`${filePath} embeds a documentation host notice in executable sample code`);
    }
    if (content.includes(LEGACY_EXAMPLE_MODEL)) staleFiles.push(filePath);
    if (content.includes(exampleModel) && filePath !== 'snippets/example-text-model.mdx') {
      hardCodedCanonicalFiles.push(filePath);
    }
    if ((content.includes('{exampleTextModel}') || content.includes('{exampleTextModelName}')) && !content.includes(SHARED_IMPORT)) {
      throw new Error(`${filePath} uses the shared example model without importing it`);
    }
    if (content.includes(EXPECTED_PLACEHOLDER)) {
      const configuredHosts = new Set();
      for (const match of codeBlocks) {
        for (const hostMatch of match[1].matchAll(/https:\/\/(?:api\.)?nano-gpt\.com(?=\/api\/(?:v1(?:legacy|thinking)?|subscription|paid|personalized|talk-to-gpt)\b)/g)) {
          configuredHosts.add(hostMatch[0]);
        }
      }
      for (const host of configuredHosts) {
        if (!(await catalogFor(host)).has(exampleModel)) {
          throw new Error(`${filePath} configures ${host}, which does not list ${exampleModel}`);
        }
      }
    }
  }

  if (unresolved.length) throw new Error(`Unresolved OpenAPI bindings:\n${unresolved.join('\n')}`);

  // Updating the shared example ID must also update copied client cost metadata.
  for (const filePath of ['integrations/clawdbot.mdx', 'integrations/openclaw.mdx']) {
    const content = (await fs.readFile(filePath, 'utf8'))
      .replaceAll(EXPECTED_PLACEHOLDER, exampleModel);
    let validatedModelCount = 0;
    for (const match of content.matchAll(/^[ \t]*```json(?:[ \t]+[^\r\n]*)?\r?\n([\s\S]*?)^[ \t]*```[ \t]*\r?$/gm)) {
      const provider = JSON.parse(match[1])?.models?.providers?.nanogpt;
      if (!provider) continue;
      const host = provider.baseUrl === undefined ? primaryOrigin : new URL(provider.baseUrl).origin;
      const catalog = await catalogFor(host);
      for (const model of provider.models || []) {
        const liveModel = liveModels.get(model.id);
        if (!liveModel) throw new Error(`${filePath} configures an unavailable model: ${model.id}`);
        if (!catalog.has(model.id)) throw new Error(`${filePath} configures ${host}, which does not list ${model.id}`);
        const pricing = liveModel.pricing;
        for (const [name, value] of Object.entries({ cost: model.cost, pricing })) {
          if (!value || typeof value !== 'object' || Array.isArray(value)) {
            throw new Error(`${filePath} ${model.id} requires a ${name} object`);
          }
        }
        for (const key of ['prompt', 'completion', 'cacheReadInputPer1kTokens', 'cacheWriteInputPer1kTokens']) {
          if (key.startsWith('cache') && pricing[key] === undefined) continue;
          if (!Number.isFinite(pricing[key])) throw new Error(`${model.id} pricing.${key} must be finite`);
        }
        const expected = {
          input: pricing.prompt,
          output: pricing.completion,
          cacheRead: pricing.cacheReadInputPer1kTokens === undefined ? undefined : pricing.cacheReadInputPer1kTokens * 1000,
          cacheWrite: pricing.cacheWriteInputPer1kTokens === undefined ? undefined : pricing.cacheWriteInputPer1kTokens * 1000,
        };
        for (const [field, value] of Object.entries(expected)) {
          if (value !== undefined && (!Number.isFinite(model.cost[field]) || Math.abs(model.cost[field] - value) > 0.000001)) {
            throw new Error(`${filePath} ${model.id} cost.${field} must match the catalog rate ${value}`);
          }
        }
        validatedModelCount++;
      }
    }
    if (!validatedModelCount) throw new Error(`${filePath} has no NanoGPT models to validate`);
  }

  if (staleFiles.length > 0) {
    throw new Error(`Legacy example model ${LEGACY_EXAMPLE_MODEL} remains in:\n- ${staleFiles.join('\n- ')}`);
  }

  if (hardCodedCanonicalFiles.length > 0) {
    throw new Error(`Canonical example model must use ${EXPECTED_PLACEHOLDER} in MDX:\n- ${hardCodedCanonicalFiles.join('\n- ')}`);
  }

  console.log(`Canonical example model is live and legacy MDX examples are absent: ${exampleModel}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
