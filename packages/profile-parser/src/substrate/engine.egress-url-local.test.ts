/**
 * An http egress URL built in a local first and passed by name — the shape plain-JS services
 * use (`const url = \`${HOST}/v1/items\`; axios.post(url)`, `this.request({ uri, method })`) —
 * resolves through that local's literal initializer. A reassigned local, or one whose value is
 * computed, stays unresolved.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExtractionProfile } from '../types.js';
import { runProfile } from './run.js';

let dir: string;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const SOURCE = `const axios = require("axios")
const HOST = process.env.ITEMS_URL

class ItemsRepository {
  async saveMany(companyUuid, items) {
    const url = \`\${HOST}/v1/companies/\${companyUuid}/items\`
    return axios.post(url, { items })
  }
  async list(companyUuid) {
    const uri = \`\${this.entrypoints.items.url}/v2/companies/\${companyUuid}/items\`
    return this.performRequest({ uri, method: "GET" })
  }
  async one(companyUuid, id) {
    const target = \`\${this.entrypoints.items.url}/v2/companies/\${companyUuid}/items/\${id}\`
    return this.performRequest({ method: "GET", uri: target })
  }
  async branched(flag) {
    let uri = \`\${HOST}/v1/a\`
    if (flag) uri = \`\${HOST}/v1/b\`
    return this.performRequest({ uri, method: "GET" })
  }
  async wrapper(path, body) {
    const url = \`\${HOST}\${path}\`
    return axios.post(url, body)
  }
  async computed(id) {
    const url = buildUrl(id)
    return axios.post(url)
  }
}
module.exports = ItemsRepository
`;

describe('http egress URL held in a local variable (plain JS)', () => {
  it('reads the literal of a never-reassigned local, positional or as an options property', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pp-url-local-'));
    writeFileSync(join(dir, 'items-repository.js'), SOURCE);
    const profile: ExtractionProfile = {
      parserId: 'test-url-local',
      substrate: { language: 'js', include: ['**/*.js'], exclude: ['**/node_modules/**'] },
      externalCalls: [
        {
          kind: 'http',
          receiver: 'axios',
          verbs: ['post'],
          url: { arg: 0, as: 'string-literal' },
          serviceName: 'items',
        },
        {
          kind: 'http',
          receiver: 'this',
          verbs: ['performRequest'],
          url: { arg: 0, as: 'object-property', key: 'uri' },
          httpMethodFrom: { arg: 0, as: 'object-property', key: 'method' },
          serviceName: 'items',
        },
      ],
    };
    const { repo } = await runProfile(profile, dir, 'url-local-test');
    const routes = repo.externalCalls
      .map(
        (c) => `${c.location?.startLine}:${c.targetDescriptor?.http?.method} ${c.targetDescriptor?.http?.pathTemplate}`,
      )
      .sort();
    expect(routes).toEqual([
      '11:GET /v2/companies/{companyUuid}/items',
      '15:GET /v2/companies/{companyUuid}/items/{id}',
      '20:undefined undefined',
      '24:undefined undefined',
      '28:undefined undefined',
      '7:POST /v1/companies/{companyUuid}/items',
    ]);
  });
});
