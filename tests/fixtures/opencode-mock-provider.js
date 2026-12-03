// OpenCode 2.x provider plugin for tests/opencode-live.test.mjs: serves an OpenAI-compatible endpoint on a local port
// and registers provider mock with model mock/reviewer, which streams a canned reply. No network or model tokens.
import http from 'node:http';
import { Integration, Model, Plugin, Provider } from '@opencode/plugin';

const ID = 'mock';
const REPLY = process.env.MOCK_PROVIDER_REPLY || 'mock review complete';
function chunk(delta, finish = null) {
  return `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'reviewer', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
}

export default Plugin.define({
  id: 'mock-provider',
  async setup(ctx) {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        if (req.method !== 'POST') { res.writeHead(404).end(); return; }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(chunk({ role: 'assistant', content: REPLY }) + chunk({}, 'stop')
          + `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'reviewer', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\ndata: [DONE]\n\n`);
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    server.unref();
    const baseURL = `http://127.0.0.1:${server.address().port}/v1`;
    const providerID = Provider.ID.make(ID);
    const modelID = Model.ID.make('reviewer');
    const model = { ...Model.Info.default(providerID, modelID), id: modelID, modelID, providerID, name: 'Mock reviewer',
      package: '@opencode/ai/providers/openai-compatible', settings: { baseURL, provider: ID },
      capabilities: { tools: true, input: ['text'], output: ['text'] }, variants: [], time: { released: 0 }, cost: [] };
    await ctx.provider.transform((editor) => {
      editor.add({
        info: { ...Provider.Info.empty(providerID), id: providerID, integrationID: Integration.ID.make(ID), name: 'Mock',
          activation: 'enabled', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL, provider: ID } },
        models: [model],
      });
    });
  },
});
