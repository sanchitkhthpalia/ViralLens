import { serverConfigSchema } from '@docchat/shared';

/** The model names from env, falling back to the config defaults. */
export function loadServerConfigDefaults(env: NodeJS.ProcessEnv = process.env): {
  embeddingModel: string;
  rerankerModel: string;
} {
  const shape = serverConfigSchema.shape;
  return {
    embeddingModel: shape.EMBEDDING_MODEL.parse(env.EMBEDDING_MODEL),
    rerankerModel: shape.RERANKER_MODEL.parse(env.RERANKER_MODEL),
  };
}
