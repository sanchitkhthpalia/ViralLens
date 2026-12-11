// Downloads the embedding and reranker weights into MODELS_DIR (default:
// .models/ in the repo root). Docker images run this at build time; the
// running app never downloads anything.
//   npm run models:download
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  AutoModelForSequenceClassification,
  AutoTokenizer,
  env,
  pipeline,
} from '@huggingface/transformers';
import { loadServerConfigDefaults } from './defaults';
import { modelsDir } from '../src/runtime';

const dir = modelsDir();
env.cacheDir = dir;
env.allowRemoteModels = true;
env.allowLocalModels = false;

const { embeddingModel, rerankerModel } = loadServerConfigDefaults();

const extractor = await pipeline('feature-extraction', embeddingModel, { dtype: 'q8' });
await extractor.dispose();
await AutoTokenizer.from_pretrained(rerankerModel);
const reranker = await AutoModelForSequenceClassification.from_pretrained(rerankerModel, {
  dtype: 'q8',
});
await reranker.dispose();

function sizeOf(p: string): number {
  const stat = statSync(p);
  if (!stat.isDirectory()) return stat.size;
  return readdirSync(p).reduce((sum, name) => sum + sizeOf(path.join(p, name)), 0);
}
for (const model of [embeddingModel, rerankerModel]) {
  const mb = sizeOf(path.join(dir, model)) / 1024 / 1024;
  console.log(`${model}: ${mb.toFixed(1)} MB in ${path.join(dir, model)}`);
}
