import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateTrainingMfu } from '../training-mfu.js';

const cases = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'server/pai/__tests__/fixtures/mfu-golden-cases.json'), 'utf8'));

describe('MFU 黄金 fixture：A100 / L20(bf16/fp8) / GP7V fp8 缺峰值', () => {
  for (const c of cases) {
    it(c.name, () => {
      const ev = evaluateTrainingMfu({ samples: c.samples, gpuName: c.gpuName });
      for (const [k, v] of Object.entries(c.expect)) {
        expect(ev[k]).toEqual(v);
      }
    });
  }
});
